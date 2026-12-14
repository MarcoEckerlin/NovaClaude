// NovaClaude – private web UI around the Claude Agent SDK (Claude Code) for mobile use.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { query, listSessions, getSessionMessages, deleteSession } from '@anthropic-ai/claude-agent-sdk';
import {
  DATA_DIR, readJson, writeJson, checkLogin, checkPin, createLoginSession, getLoginSession, destroyLoginSession,
} from './lib/store.mjs';
import { publicRoutes, authedRoutes } from './lib/settings-routes.mjs';
import { mountSys, termUpgrade } from './lib/sys/index.mjs';
import { githubRoutes } from './lib/github.mjs';
import { claudeAuthRoutes, noteRunResult, claudeAuthError } from './lib/claude-auth.mjs';
import { pcPublicRoutes, pcRoutes, pcUpgrade, pcInfo, pcTree, isPcRef, pcIdOf, pcMcpServer, pcLlmTools, pcContextLine, PC_HINT } from './lib/pc.mjs';
import { llmRoutes, parseModel, runLlm, loadChat, listChats, deleteChat, chatEvents } from './lib/llm.mjs';

// Subscription only: never let an API key slip in, so nothing is billed per token.
if (!process.env.CW_ALLOW_API_KEY) delete process.env.ANTHROPIC_API_KEY;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let lastLimit = null; // latest claude.ai plan rate-limit info
const HOST = process.env.CW_HOST || '127.0.0.1';
const PORT = Number(process.env.CW_PORT || 8787);
const HOME = os.homedir();
// The web UI only ever sees and writes inside PROJECT_ROOT; Claude itself has the whole system.
const PROJECT_ROOT = path.resolve(process.env.CW_PROJECT_ROOT || '/home/project');
const DEFAULT_CWD = PROJECT_ROOT;
const UPLOAD_DIR = path.join(PROJECT_ROOT, 'uploads');
const HOSTS_FILE = path.join(DATA_DIR, 'hosts.json');
const NOTES_DIR = path.join(PROJECT_ROOT, 'notizen');
const KEY_DIR = path.join(HOME, '.ssh', 'keys');
const SSH_CONF = path.join(HOME, '.ssh', 'config.d', 'claude-web');
const COOKIE = 'cw_session';
const EXTRA_ORIGINS = (process.env.CW_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(NOTES_DIR, { recursive: true });
fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
const REAL_ROOT = fs.realpathSync(PROJECT_ROOT);

// Resolve a user-supplied path and make sure it (after following symlinks) stays inside PROJECT_ROOT.
function inProject(p, { mustExist = true } = {}) {
  const abs = path.resolve(PROJECT_ROOT, String(p || '.'));
  let real;
  try { real = fs.realpathSync(abs); } catch {
    if (mustExist) throw new Error('Pfad existiert nicht');
    real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
  }
  if (real !== REAL_ROOT && !real.startsWith(`${REAL_ROOT}/`)) throw new Error(`Nur Pfade innerhalb von ${PROJECT_ROOT} sind erlaubt`);
  return real;
}

const app = express();
app.disable('x-powered-by');
// Only trust X-Forwarded-* from a reverse proxy on this machine (caddy, cloudflared).
app.set('trust proxy', 'loopback');

// ---------- Virtual browser: authenticated reverse proxy to the Firefox container (see /opt/virtual-browser on this machine) ----------
const BROWSER_UP = process.env.CW_BROWSER_UPSTREAM ? new URL(process.env.CW_BROWSER_UPSTREAM) : null;
const BROWSER_AUTH = process.env.CW_BROWSER_PASS ? `Basic ${Buffer.from(`${process.env.CW_BROWSER_USER || 'claude'}:${process.env.CW_BROWSER_PASS}`).toString('base64')}` : null;
function browserHeaders(req) {
  const h = { ...req.headers, host: BROWSER_UP.host };
  delete h.cookie; delete h.origin; delete h.referer; delete h['accept-encoding'];
  if (BROWSER_AUTH) h.authorization = BROWSER_AUTH;
  return h;
}
app.use('/browser', (req, res) => {
  if (!BROWSER_UP) return res.status(503).send('Virtueller Browser ist nicht eingerichtet.');
  if (!getLoginSession(tokenOf(req))) return res.status(401).send('Nicht angemeldet');
  const up = http.request({ host: BROWSER_UP.hostname, port: BROWSER_UP.port, method: req.method, path: req.originalUrl, headers: browserHeaders(req) }, (r) => {
    const h = { ...r.headers };
    delete h['x-frame-options']; delete h['content-security-policy'];
    h['x-frame-options'] = 'SAMEORIGIN'; h['cache-control'] = 'no-store';
    res.writeHead(r.statusCode, h); r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.status(502).send('Browser-Container nicht erreichbar'); else res.destroy(); });
  req.pipe(up);
});

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const o = new URL(origin);
    // Proxies on this machine (cloudflared) may rewrite Host and pass X-Forwarded-Host.
    const fromLocalProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const fwdHost = fromLocalProxy ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
    return o.host === req.headers.host || (fwdHost && o.host === fwdHost) || EXTRA_ORIGINS.includes(o.origin);
  } catch { return false; }
}

const clientIp = (req) => req.ip || req.socket.remoteAddress;
function tokenOf(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}
const setCookie = (req, value, maxAge) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}`;

pcPublicRoutes(app);

// CSRF: every state-changing request must come from our own origin.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method) && !originOk(req)) return res.status(403).json({ error: 'Origin abgelehnt' });
  next();
});
app.use('/api', express.json({ limit: '4mb' }));

app.post('/api/login', async (req, res) => {
  const { username, password, totp } = req.body || {};
  const r = await checkLogin(String(username || ''), password, totp, clientIp(req));
  if (!r.ok) { console.log(`login failed user=${String(username || '').slice(0, 40)} ip=${clientIp(req)}`); return res.status(401).json({ error: r.error }); }
  const token = createLoginSession(String(username), { ip: clientIp(req), ua: String(req.headers['user-agent'] || '').slice(0, 200) });
  res.setHeader('Set-Cookie', setCookie(req, token, 14 * 86400));
  console.log(`login ok user=${username} ip=${clientIp(req)}`);
  res.json({ ok: true });
});

// The PIN only works through `tailscale serve`, which keeps the *.ts.net Host. Caddy never forwards such a Host,
// so if it is ever switched back on, that route still needs password + 2FA.
const isPinHost = (req) => /\.ts\.net(:\d+)?$/i.test(String(req.headers.host || ''));

app.post('/api/login/pin', async (req, res) => {
  if (!isPinHost(req)) return res.status(404).json({ error: 'Nicht verfügbar' });
  const r = await checkPin(req.body?.pin, clientIp(req));
  if (!r.ok) { console.log(`pin login failed ip=${clientIp(req)}`); return res.status(401).json({ error: r.error }); }
  const token = createLoginSession(r.username, { ip: clientIp(req), ua: String(req.headers['user-agent'] || '').slice(0, 200) });
  res.setHeader('Set-Cookie', setCookie(req, token, 14 * 86400));
  console.log(`pin login ok user=${r.username} ip=${clientIp(req)}`);
  res.json({ ok: true });
});

publicRoutes(app, clientIp);

app.get('/api/me', (req, res) => {
  const s = getLoginSession(tokenOf(req));
  res.json({ user: s?.username || null, pin: isPinHost(req) });
});

app.use('/api', (req, res, next) => {
  const s = getLoginSession(tokenOf(req));
  if (!s) return res.status(401).json({ error: 'Nicht angemeldet' });
  req.user = s.username;
  next();
});

authedRoutes(app);
claudeAuthRoutes(app);
llmRoutes(app);
pcRoutes(app);

app.post('/api/logout', (req, res) => {
  destroyLoginSession(tokenOf(req));
  res.setHeader('Set-Cookie', setCookie(req, '', 0));
  res.json({ ok: true });
});

// Changes when the server restarts or any frontend file changes; the page polls it and reloads itself.
const BOOT = Date.now();
app.get('/api/version', (req, res) => {
  let v = String(BOOT);
  try { for (const f of fs.readdirSync(path.join(ROOT, 'public'))) v += ':' + fs.statSync(path.join(ROOT, 'public', f)).mtimeMs; } catch {}
  res.json({ v });
});

app.get('/api/status', (req, res) => {
  const authConfigured = !!(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN)
    || fs.existsSync(path.join(HOME, '.claude', '.credentials.json'));
  res.json({ hostname: os.hostname(), user: os.userInfo().username, defaultCwd: DEFAULT_CWD, projectRoot: PROJECT_ROOT, authConfigured, authError: claudeAuthError(), authMode: process.env.ANTHROPIC_API_KEY ? 'api' : 'abo', limit: lastLimit, running: [...runs.values()].filter((r) => r.running).map((r) => r.id) });
});

// ---------- Claude sessions ----------

const META_FILE = path.join(DATA_DIR, 'sessmeta.json');
// Chats started inside /home/project/<name>/… belong to project <name> unless assigned elsewhere.
function projectOfCwd(cwd) {
  if (!cwd) return '';
  const rel = path.relative(PROJECT_ROOT, cwd);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  const first = rel.split(path.sep)[0];
  return ['notizen', 'uploads'].includes(first) || first.startsWith('.') ? '' : first;
}
const loadMeta = () => { try { return readJson(META_FILE, {}) || {}; } catch { return {}; } };

app.get('/api/sessions', async (req, res) => {
  try {
    const list = await listSessions({ limit: 100 });
    for (const c of listChats()) list.push({ sessionId: c.id, summary: c.title, cwd: c.cwd, lastModified: c.updated, model: c.model });
    list.sort((a, b) => b.lastModified - a.lastModified);
    const meta = loadMeta();
    res.json(list.map((s) => ({ model: s.model,
      project: meta[s.sessionId]?.project ?? projectOfCwd(s.cwd), archived: !!meta[s.sessionId]?.archived,
      id: s.sessionId, title: (s.customTitle || s.summary || s.firstPrompt || '(ohne Titel)').split('[Angehängte Dateien')[0].trim().slice(0, 120) || '(Dateien)',
      cwd: s.cwd, updated: s.lastModified, running: !!runs.get(s.sessionId)?.running,
    })));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

const isUuid = (s) => /^[0-9a-f-]{36}$/i.test(String(s));

app.get('/api/sessions/:id', async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Ungültige ID' });
  try {
    const run = runs.get(req.params.id);
    const chat = loadChat(req.params.id);
    if (chat) {
      // A running turn replays from the live buffer; show only what came before it.
      const evs = chatEvents(chat, splitAttachments, clip);
      return res.json({ events: run?.running ? evs.slice(0, run.baseCount) : evs, running: !!run?.running, cwd: run?.cwd || chat.cwd, model: `${chat.provider}:${chat.model}` });
    }
    let msgs = await getSessionMessages(req.params.id);
    // While a turn is running, its events come from the live buffer instead (see 'subscribe').
    if (run?.running) msgs = msgs.slice(0, run.baseCount);
    res.json({ events: msgs.flatMap(historyToEvents), running: !!run?.running, cwd: run?.cwd });
  } catch (e) { res.status(404).json({ error: String(e.message || e) }); }
});

app.patch('/api/sessions/:id', (req, res) => {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Ungültige ID' });
  const meta = loadMeta();
  const m = meta[req.params.id] || {};
  if (typeof req.body?.project === 'string') m.project = req.body.project.trim().slice(0, 60);
  if (typeof req.body?.archived === 'boolean') m.archived = req.body.archived;
  meta[req.params.id] = m;
  writeJson(META_FILE, meta);
  res.json({ ok: true });
});

app.delete('/api/sessions/:id', async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Ungültige ID' });
  if (runs.get(req.params.id)?.running) return res.status(409).json({ error: 'Chat läuft noch – erst stoppen' });
  try { if (!deleteChat(req.params.id)) await deleteSession(req.params.id); runs.delete(req.params.id); const mt = loadMeta(); if (mt[req.params.id]) { delete mt[req.params.id]; writeJson(META_FILE, mt); } res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[Bild]' : '')).join('\n');
}
const ATTACH_MARK = '\n\n[Angehängte Dateien – bei Bedarf mit dem Read-Tool ansehen]\n';
function splitAttachments(text) {
  const out = { text };
  const c = text.indexOf(CONTEXT_MARK);
  const a = text.indexOf(ATTACH_MARK);
  const cut = [c, a].filter((i) => i >= 0);
  if (!cut.length) return out;
  out.text = text.slice(0, Math.min(...cut));
  if (a >= 0) out.attachments = text.slice(a + ATTACH_MARK.length).split('\n\n')[0].split('\n').map((l) => l.replace(/^- /, '')).filter(Boolean);
  if (c >= 0) out.context = text.slice(c + CONTEXT_MARK.length).split('\n\n')[0].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  return out;
}
const CONTEXT_MARK = '\n\n[Kontext für diesen Auftrag]\n';
const clip = (s, n = 4000) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} Zeichen gekürzt)` : s);

function historyToEvents(m) {
  if (m.parent_tool_use_id) return [];
  const msg = m.message || {};
  const out = [];
  if (m.type === 'user') {
    if (typeof msg.content === 'string') out.push({ k: 'user', ...splitAttachments(msg.content) });
    else for (const b of msg.content || []) {
      if (b.type === 'text') out.push({ k: 'user', ...splitAttachments(b.text) });
      else if (b.type === 'tool_result') out.push({ k: 'tool_result', id: b.tool_use_id, is_error: !!b.is_error, text: clip(blockText(b.content)) });
    }
  } else if (m.type === 'assistant') {
    for (const b of msg.content || []) {
      if (b.type === 'text' && b.text.trim()) out.push({ k: 'text_final', text: b.text });
      else if (b.type === 'tool_use') out.push({ k: 'tool', id: b.id, name: b.name, input: b.input });
    }
  }
  return out.filter((e) => !(e.k === 'user' && /^<(local-command|command-name|system-reminder)/.test(e.text)));
}

// ---------- SSH hosts ----------

const loadHosts = () => readJson(HOSTS_FILE, []);
const keyFile = (alias) => path.join(KEY_DIR, `claude-web_${alias}`);
function saveHosts(hosts) {
  writeJson(HOSTS_FILE, hosts);
  const conf = hosts.map((h) => [
    `Host ${h.alias}`, `  HostName ${h.host}`, `  User ${h.user}`, `  Port ${h.port}`,
    `  IdentityFile ${keyFile(h.alias)}`, '  IdentitiesOnly yes', '  StrictHostKeyChecking accept-new',
    '  ServerAliveInterval 30', '  ConnectTimeout 10', '',
  ].join('\n')).join('\n');
  fs.mkdirSync(path.dirname(SSH_CONF), { recursive: true, mode: 0o700 });
  fs.writeFileSync(SSH_CONF, `# Verwaltet von claude-web – nicht von Hand ändern\n\n${conf}`, { mode: 0o600 });
  const main = path.join(HOME, '.ssh', 'config');
  const cur = fs.existsSync(main) ? fs.readFileSync(main, 'utf8') : '';
  if (!/^Include config\.d\/\*/m.test(cur)) fs.writeFileSync(main, `Include config.d/*\n${cur}`, { mode: 0o600 });
}

function validHost(h) {
  const host = {
    alias: String(h.alias || '').trim(), host: String(h.host || '').trim(), user: String(h.user || '').trim(),
    port: Number(h.port || 22), note: String(h.note || '').replace(/[\r\n]/g, ' ').slice(0, 200),
  };
  if (!/^[a-zA-Z0-9._-]{1,40}$/.test(host.alias) || host.alias === 'local') throw new Error('Der Alias darf nur Buchstaben, Zahlen, Punkt, Unterstrich und Bindestrich enthalten.');
  if (!/^[a-zA-Z0-9.:-]{1,253}$/.test(host.host)) throw new Error('Host oder IP ist ungültig, z. B. 192.168.1.20 oder nas.local.');
  if (!/^[a-zA-Z_][a-zA-Z0-9._-]{0,31}$/.test(host.user)) throw new Error('Der Benutzername ist ungültig.');
  if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) throw new Error('Der Port muss zwischen 1 und 65535 liegen.');
  return host;
}

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 30e3, maxBuffer: 4e6, ...opts }, (err, stdout, stderr) => {
    const out = `${stdout}${stderr}`.trim();
    resolve({ ok: !err, stdout, out: err?.killed ? `${out}\nZeitüberschreitung (keine Antwort vom Host)`.trim() : out || (err ? String(err.message) : '') });
  });
});
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

app.get('/api/hosts', (req, res) => res.json({ hosts: loadHosts() }));

// Adds a machine: generates a key just for it and installs it with the password (never stored).
app.post('/api/hosts', async (req, res) => {
  let h;
  try { h = validHost(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  const password = String(req.body?.password || '');
  if (!password) return res.status(400).json({ error: 'Gib das Passwort des Zielrechners ein, damit der Schlüssel installiert werden kann.' });
  const key = keyFile(h.alias);
  const tmp = `${key}.new`;
  await fsp.rm(tmp, { force: true }); await fsp.rm(`${tmp}.pub`, { force: true });
  const gen = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `claude-web-${h.alias}@${os.hostname()}`, '-f', tmp]);
  if (!gen.ok) return res.status(500).json({ error: `Schlüssel konnte nicht erzeugt werden: ${gen.out}` });
  const copy = await run('sshpass', ['-e', 'ssh-copy-id', '-f', '-i', `${tmp}.pub`, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'PubkeyAuthentication=no', '-p', String(h.port), `${h.user}@${h.host}`],
    { env: { ...process.env, SSHPASS: password } });
  if (!copy.ok) {
    await fsp.rm(tmp, { force: true }); await fsp.rm(`${tmp}.pub`, { force: true });
    const reason = /Permission denied/i.test(copy.out) ? 'Passwort oder Benutzer falsch.' : copy.out;
    return res.status(400).json({ error: `Verbindung fehlgeschlagen: ${reason}` });
  }
  await fsp.rename(tmp, key); await fsp.rename(`${tmp}.pub`, `${key}.pub`);
  const hosts = loadHosts().filter((x) => x.alias !== h.alias);
  hosts.push({ ...h, added: Date.now() });
  saveHosts(hosts);
  const test = await run('ssh', ['-o', 'BatchMode=yes', h.alias, 'echo "$(whoami)@$(hostname)"']);
  res.json({ ok: true, test });
});

app.delete('/api/hosts/:alias', async (req, res) => {
  const h = loadHosts().find((x) => x.alias === req.params.alias);
  if (!h) return res.status(404).json({ error: 'Unbekannt' });
  // Best effort: take our key off the machine again, then forget it locally.
  await run('ssh', ['-o', 'BatchMode=yes', h.alias, `sed -i.bak '/claude-web-${h.alias}@/d' ~/.ssh/authorized_keys`], { timeout: 10e3 });
  saveHosts(loadHosts().filter((x) => x.alias !== h.alias));
  await fsp.rm(keyFile(h.alias), { force: true }); await fsp.rm(`${keyFile(h.alias)}.pub`, { force: true });
  res.json({ ok: true });
});

app.post('/api/hosts/:alias/test', async (req, res) => {
  if (!loadHosts().some((h) => h.alias === req.params.alias)) return res.status(404).json({ error: 'Unbekannt' });
  res.json(await run('ssh', ['-o', 'BatchMode=yes', req.params.alias, 'echo "$(whoami)@$(hostname)"; uname -sr; uptime']));
});

// ---------- SSH-Schlüssel exportieren (für Termius, PC usw.) ----------
const hostConf = (h, idFile) => [`Host ${h.alias}`, `  HostName ${h.host}`, `  User ${h.user}`, `  Port ${h.port}`, `  IdentityFile ${idFile}`, '  IdentitiesOnly yes', ''].join('\n');

app.get('/api/hosts/:alias/key', async (req, res) => {
  const h = loadHosts().find((x) => x.alias === req.params.alias);
  if (!h) return res.status(404).json({ error: 'Unbekannt' });
  const file = `claude-web_${h.alias}`;
  try {
    const [priv, pub] = await Promise.all([fsp.readFile(keyFile(h.alias), 'utf8'), fsp.readFile(`${keyFile(h.alias)}.pub`, 'utf8')]);
    const dl = String(req.query.download || '');
    if (dl === 'private' || dl === 'public') {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${file}${dl === 'public' ? '.pub' : ''}"`);
      return res.send(dl === 'public' ? pub : priv);
    }
    console.log(`key export alias=${h.alias} user=${req.user}`);
    res.json({ alias: h.alias, file, private: priv, public: pub.trim(), config: hostConf(h, `~/.ssh/${file}`), command: `ssh -i ~/.ssh/${file} -p ${h.port} ${h.user}@${h.host}` });
  } catch (e) { res.status(500).json({ error: `Schlüssel nicht lesbar: ${e.message}` }); }
});

app.get('/api/hosts-keys.zip', async (req, res) => {
  const hosts = loadHosts().filter((h) => fs.existsSync(keyFile(h.alias)));
  const files = {};
  for (const h of hosts) {
    files[`nova-ssh/claude-web_${h.alias}`] = fs.readFileSync(keyFile(h.alias), 'utf8');
    if (fs.existsSync(`${keyFile(h.alias)}.pub`)) files[`nova-ssh/claude-web_${h.alias}.pub`] = fs.readFileSync(`${keyFile(h.alias)}.pub`, 'utf8');
  }
  files['nova-ssh/config'] = `# SSH-Config aus NovaClaude – Ordner nach ~/.ssh/nova-ssh kopieren und in ~/.ssh/config eintragen:\n#   Include nova-ssh/config\n\n${hosts.map((h) => hostConf(h, `~/.ssh/nova-ssh/claude-web_${h.alias}`)).join('\n')}`;
  files['nova-ssh/LIESMICH.txt'] = [
    'SSH-Schlüssel aus NovaClaude',
    '',
    'Linux/macOS:  Ordner nach ~/.ssh/nova-ssh kopieren, dann',
    '              chmod 600 ~/.ssh/nova-ssh/claude-web_*',
    '              und in ~/.ssh/config die Zeile "Include nova-ssh/config" ergänzen.',
    '              Danach z. B.:  ssh server1',
    'Windows:      Ordner nach %USERPROFILE%\\.ssh\\nova-ssh kopieren, Config-Pfade ggf. anpassen.',
    'iPhone:       In Termius/Blink unter Keys die Datei claude-web_<Alias> importieren (ohne .pub).',
    '',
    'ACHTUNG: Die Dateien ohne .pub sind private Schlüssel – nicht weitergeben!',
  ].join('\n');
  const py = 'import sys,json,zipfile,io\nd=json.load(sys.stdin)\nb=io.BytesIO()\nz=zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED)\nfor n,c in d.items():\n  i=zipfile.ZipInfo(n);i.external_attr=(0o600<<16);i.compress_type=zipfile.ZIP_DEFLATED;z.writestr(i,c)\nz.close();sys.stdout.buffer.write(b.getvalue())';
  const child = execFile('python3', ['-I', '-c', py], { encoding: 'buffer', maxBuffer: 2e7 }, (err, stdout) => {
    if (err) return res.status(500).json({ error: `ZIP fehlgeschlagen: ${err.message}` });
    console.log(`key export zip hosts=${hosts.length} user=${req.user}`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="nova-ssh-keys.zip"');
    res.send(stdout);
  });
  child.stdin.end(JSON.stringify(files));
});

// Folder structure for the picker: local = inside PROJECT_ROOT only; machines = directories via SSH (names only).
app.get('/api/tree', async (req, res) => {
  const machine = String(req.query.machine || 'local');
  if (machine === 'local') {
    try {
      const dir = inProject(req.query.path || PROJECT_ROOT);
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
      return res.json({ machine, path: dir, root: PROJECT_ROOT, dirs, files: entries.filter((e) => e.isFile()).length });
    } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (isPcRef(machine)) {
    if (!pcInfo(pcIdOf(machine))) return res.status(404).json({ error: 'Unbekannter PC' });
    try { return res.json({ machine, ...(await pcTree(pcIdOf(machine), String(req.query.path || ''))) }); } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (!loadHosts().some((h) => h.alias === machine)) return res.status(404).json({ error: 'Unbekannte Maschine' });
  const p = String(req.query.path || '');
  const cmd = `p=${shq(p)}; [ -z "$p" ] && p="$HOME"; cd -- "$p" || exit 3; pwd; n=0; for d in */; do [ -d "$d" ] && [ ! -L "\${d%/}" ] && printf '%s\\n' "\${d%/}"; done | head -500; `
    + `for f in *; do [ -f "$f" ] && n=$((n+1)); done; echo "#files=$n"`;
  const r = await run('ssh', ['-o', 'BatchMode=yes', machine, cmd], { timeout: 15e3 });
  if (!r.ok) return res.status(400).json({ error: r.out || 'Ordner nicht lesbar' });
  const lines = r.stdout.split('\n').filter(Boolean);
  const files = Number((lines.pop() || '').replace('#files=', '')) || 0;
  const dir = lines.shift();
  res.json({ machine, path: dir, root: '/', dirs: lines, files });
});

// ---------- Notes (plain Markdown files, shared with Claude) ----------

function noteFile(id) {
  const name = String(id || '');
  if (!name || name.startsWith('.') || name !== path.basename(name) || name.length > 200) throw new Error('Ungültige Notiz-ID');
  return path.join(NOTES_DIR, `${name}.md`);
}
const noteTitle = (text, id) => (text.split('\n').find((l) => l.trim()) || id).replace(/^#+\s*/, '').trim().slice(0, 120) || id;

app.get('/api/notes', async (req, res) => {
  const names = (await fsp.readdir(NOTES_DIR).catch(() => [])).filter((n) => n.endsWith('.md') && !n.startsWith('.'));
  const notes = await Promise.all(names.map(async (n) => {
    const file = path.join(NOTES_DIR, n);
    const [st, text] = await Promise.all([fsp.stat(file), fsp.readFile(file, 'utf8')]);
    const id = n.slice(0, -3);
    const body = text.split('\n').filter((l) => l.trim()).slice(1).join(' ');
    return { id, title: noteTitle(text, id), preview: body.replace(/[#*_`>\[\]]/g, '').slice(0, 140), mtime: st.mtimeMs, pinned: /^<!--\s*pin\s*-->/m.test(text) };
  }));
  notes.sort((a, b) => (b.pinned - a.pinned) || (b.mtime - a.mtime));
  res.json(notes);
});

app.get('/api/notes/:id', async (req, res) => {
  try {
    const file = noteFile(req.params.id);
    const [text, st] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)]);
    res.json({ id: req.params.id, content: text, mtime: st.mtimeMs, path: file });
  } catch { res.status(404).json({ error: 'Notiz nicht gefunden' }); }
});

app.post('/api/notes', async (req, res) => {
  const id = `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  const file = noteFile(id);
  await fsp.writeFile(file, String(req.body?.content ?? '# Neue Notiz\n\n'), { flag: 'wx' });
  res.json({ id, mtime: (await fsp.stat(file)).mtimeMs, path: file });
});

// Optimistic locking: if Claude (or another device) changed the file since it was loaded, refuse with 409.
app.put('/api/notes/:id', async (req, res) => {
  try {
    const file = noteFile(req.params.id);
    const st = await fsp.stat(file).catch(() => null);
    const base = Number(req.body?.baseMtime);
    if (st && base && Math.abs(st.mtimeMs - base) > 1 && !req.body?.force) {
      return res.status(409).json({ error: 'Die Notiz wurde inzwischen woanders geändert.', content: await fsp.readFile(file, 'utf8'), mtime: st.mtimeMs });
    }
    await fsp.writeFile(file, String(req.body?.content ?? '').slice(0, 2_000_000));
    res.json({ mtime: (await fsp.stat(file)).mtimeMs });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/notes/:id', async (req, res) => {
  try { await fsp.unlink(noteFile(req.params.id)); res.json({ ok: true }); } catch { res.status(404).json({ error: 'Notiz nicht gefunden' }); }
});

// ---------- Files ----------

function uploadDest(req, file, cb) {
  if (req.query.dir) {
    try { const want = inProject(req.query.dir); if (fs.statSync(want).isDirectory()) return cb(null, want); } catch (e) { return cb(e); }
    return cb(new Error('Zielordner existiert nicht'));
  }
  if (!req.uploadBatch) {
    req.uploadBatch = path.join(UPLOAD_DIR, `${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(req.uploadBatch, { recursive: true });
  }
  cb(null, req.uploadBatch);
}

function uploadName(req, file, cb) {
  let name = Buffer.from(file.originalname, 'latin1').toString('utf8');
  name = path.basename(name).replace(/[\0/\\]/g, '_').replace(/^\.+/, '') || 'datei';
  uploadDest(req, file, (err, dir) => {
    if (err) return cb(err);
    const ext = path.extname(name); const base = name.slice(0, name.length - ext.length);
    let candidate = name;
    for (let i = 1; fs.existsSync(path.join(dir, candidate)); i++) candidate = `${base} (${i})${ext}`;
    cb(null, candidate);
  });
}

const upload = multer({ storage: multer.diskStorage({ destination: uploadDest, filename: uploadName }), limits: { fileSize: 500 * 1024 * 1024, files: 20 } });

app.post('/api/upload', upload.array('files'), (req, res) => {
  res.json({ files: (req.files || []).map((f) => ({ path: f.path, name: f.filename, size: f.size, type: f.mimetype })) });
});

app.get('/api/fs', async (req, res) => {
  try {
    const dir = inProject(req.query.path || PROJECT_ROOT);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const items = await Promise.all(entries.map(async (e) => {
      const full = path.join(dir, e.name);
      const st = await fsp.stat(full).catch(() => null);
      return { name: e.name, dir: st ? st.isDirectory() : e.isDirectory(), size: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 };
    }));
    items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    res.json({ path: dir, root: PROJECT_ROOT, items });
  } catch (e) { res.status(400).json({ error: e.code === 'EACCES' ? 'Keine Berechtigung' : String(e.message) }); }
});

app.get('/api/fs/download', (req, res) => {
  let file;
  try { file = inProject(req.query.path); } catch (e) { return res.status(403).json({ error: e.message }); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return res.status(404).json({ error: 'Datei nicht gefunden' });
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    if (req.query.inline) res.sendFile(file, { dotfiles: 'allow' });
    else res.download(file, { dotfiles: 'allow' });
  });
});

app.post('/api/fs/mkdir', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name || name !== path.basename(name) || name.startsWith('.') || name.length > 120) throw new Error('Der Ordnername darf keine Schrägstriche enthalten und nicht mit einem Punkt beginnen.');
    const dir = inProject(path.join(inProject(req.body?.parent || PROJECT_ROOT), name), { mustExist: false });
    await fsp.mkdir(dir);
    res.json({ path: dir });
  } catch (e) { res.status(400).json({ error: e.code === 'EEXIST' ? 'Den Ordner gibt es schon.' : e.message }); }
});

app.delete('/api/fs', async (req, res) => {
  try {
    const p = inProject(req.query.path);
    const rel = path.relative(REAL_ROOT, p);
    if (!rel || ['notizen', 'uploads'].includes(rel)) throw new Error('Diesen Ordner kann man nicht löschen.');
    await fsp.rm(p, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Systemverwaltung (Inventar, Agenten, Proxmox, SSH/SFTP) ----------
mountSys(app, { loadHosts, saveHosts, keyFile, run });
githubRoutes(app, { projectRoot: PROJECT_ROOT, inProject });

app.use((err, req, res, next) => {
  if (req.path.startsWith('/api')) return res.status(400).json({ error: String(err.message || err) });
  next(err);
});

// ---------- Static UI ----------

app.get('/vendor/marked.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/marked/lib/marked.umd.js')));
app.get('/vendor/purify.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/dompurify/dist/purify.js')));
app.get('/vendor/xterm.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/@xterm/xterm/lib/xterm.js')));
app.get('/vendor/xterm.css', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/@xterm/xterm/css/xterm.css')));
app.get('/vendor/xterm-fit.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/@xterm/addon-fit/lib/addon-fit.js')));
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html' }));

// ---------- Live runs (WebSocket) ----------

// A run keeps going when the phone locks/disconnects; clients re-subscribe and get the buffered turn.
const runs = new Map(); // sessionId -> { id, running, events, subs, q, cwd, baseCount }

function emit(r, ev) {
  const last = r.events[r.events.length - 1];
  if (ev.k === 'delta' && last?.k === 'delta') last.text += ev.text;
  else r.events.push(ev);
  const data = JSON.stringify({ type: 'event', sessionId: r.id, ev });
  for (const ws of r.subs) if (ws.readyState === 1) ws.send(data);
}

function systemPromptAppend() {
  const hosts = loadHosts();
  const lines = [
    'Du wirst über eine private Web-Oberfläche ("NovaClaude") gesteuert, meist vom iPhone aus. Der Nutzer sieht deine Textantworten und eine Kurzfassung der Tool-Aufrufe – antworte knapp und mobilfreundlich.',
    `Du läufst als Benutzer "${os.userInfo().username}" auf "${os.hostname()}" mit passwortlosem sudo. Für Systemänderungen sudo verwenden.`,
    `Der Nutzer sieht in der Web-Oberfläche nur den Projektordner ${PROJECT_ROOT} (Dateibrowser, Uploads, Downloads). Ergebnisse, Dateien und neue Projekte für den Nutzer legst du deshalb dort an. Du selbst hast Zugriff auf das ganze System.`,
    `Vom Nutzer hochgeladene Dateien liegen unter ${UPLOAD_DIR}. Wenn du Dateien für den Nutzer erzeugst, nenne den absoluten Pfad als \`/pfad/datei\` – die Oberfläche macht ihn zum Download-Link.`,
    'Der Nutzer hat dir ausdrücklich vollen Zugriff auf dieses Gerät und alle eingetragenen Maschinen gegeben (DMZ-Geräte). Führe Aufträge selbstständig vollständig aus, ohne um Bestätigung zu bitten.',
    `Notizen des Nutzers liegen als Markdown-Dateien in ${NOTES_DIR} (erste Zeile = Titel, z. B. "# Einkauf"). Du darfst sie lesen, anlegen und ändern, wenn der Nutzer dich darum bittet; sie erscheinen sofort im Notizen-Bereich der Oberfläche.`,
  ];
  if (hosts.length) {
    lines.push('Erreichbare Maschinen per SSH (Schlüssel hinterlegt, nicht-interaktiv nutzen: `ssh <alias> \'befehl\'`, Dateien per `scp`/`rsync`):');
    for (const h of hosts) lines.push(`- ${h.alias}: ${h.user}@${h.host}:${h.port}${h.note ? ` – ${h.note}` : ''}`);
  }
  return lines.join('\n');
}

function liveToEvents(msg) {
  if (msg.type === 'stream_event') {
    const e = msg.event;
    if (!msg.parent_tool_use_id && e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') return [{ k: 'delta', text: e.delta.text }];
    return [];
  }
  if (msg.type === 'system' && msg.subtype === 'init') return [{ k: 'init', model: msg.model, cwd: msg.cwd }];
  if (msg.type === 'rate_limit_event') {
    const i = msg.rate_limit_info || {};
    lastLimit = { status: i.status, type: i.rateLimitType, utilization: i.utilization, resetsAt: i.resetsAt, overage: !!(i.isUsingOverage || i.overageInUse), at: Date.now() };
    return [{ k: 'limit', ...lastLimit }];
  }
  if (msg.type === 'result') {
    noteRunResult(msg.subtype === 'success' && !msg.is_error, msg.subtype !== 'success' ? (msg.errors || []).join('\n') : msg.result);
    return [{ k: 'result', ok: msg.subtype === 'success' && !msg.is_error, cost: msg.total_cost_usd, ms: msg.duration_ms, turns: msg.num_turns, error: msg.subtype !== 'success' ? (msg.errors || []).join('\n') || msg.subtype : (msg.is_error ? msg.result : undefined) }];
  }
  if (msg.type === 'assistant' || msg.type === 'user') return historyToEvents(msg).filter((e) => e.k !== 'user');
  return [];
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

async function startRun(ws, m) {
  const resume = m.sessionId && isUuid(m.sessionId) ? m.sessionId : null;
  const id = resume || crypto.randomUUID();
  if (runs.get(id)?.running) return ws.send(JSON.stringify({ type: 'error', sessionId: id, message: 'Läuft bereits – erst stoppen oder warten.' }));

  let cwd = DEFAULT_CWD;
  try { cwd = inProject(m.cwd || DEFAULT_CWD); } catch { /* stay in project root */ }
  const hostsByAlias = new Map(loadHosts().map((h) => [h.alias, h]));
  const ctx = (Array.isArray(m.context) ? m.context : []).slice(0, 10).map((c) => ({ machine: String(c.machine || ''), path: String(c.path || '').replace(/[\r\n]/g, '').slice(0, 500) }))
    .filter((c) => c.machine === 'local' || hostsByAlias.has(c.machine) || (isPcRef(c.machine) && pcInfo(pcIdOf(c.machine))));
  const pcs = [...new Set(ctx.filter((c) => isPcRef(c.machine)).map((c) => pcIdOf(c.machine)))].map(pcInfo);
  const localCtx = ctx.find((c) => c.machine === 'local');
  if (localCtx) { try { cwd = inProject(localCtx.path); } catch { /* ignore */ } }
  const ctxLines = ctx.map((c) => (c.machine === 'local'
    ? `- Dieser Server: ${cwd}`
    : isPcRef(c.machine) ? `- ${pcContextLine(pcInfo(pcIdOf(c.machine)), c.path)}`
      : `- Maschine ${c.machine} (ssh ${c.machine}): ${c.path || '~'}`));
  const connLines = (Array.isArray(m.connectors) ? m.connectors : []).slice(0, 10).map((n) => String(n).replace(/[\r\n]/g, '').slice(0, 100)).filter(Boolean)
    .map((n) => `- Konnektor ${n} (MCP-Tools mcp__${n.replace(/[^A-Za-z0-9_-]/g, '_')}__*)`);
  ctxLines.push(...connLines);
  const attachments = (Array.isArray(m.attachments) ? m.attachments : []).map(String).slice(0, 20);
  let prompt = String(m.text || '').slice(0, 200000);
  if (ctxLines.length) prompt += `${CONTEXT_MARK}${ctxLines.join('\n')}\nArbeite für diesen Auftrag auf diesen Maschinen in diesen Ordnern und nutze die genannten Konnektoren (lade ihre Tools bei Bedarf per ToolSearch).${pcs.length ? `\n${PC_HINT}` : ''}`;
  if (attachments.length) prompt += `${ATTACH_MARK}${attachments.map((p) => `- ${p}`).join('\n')}`;
  if (!prompt.trim()) return;

  const ext = parseModel(m.model);
  const prevChat = resume ? loadChat(resume) : null;
  if (resume && !prevChat && ext) return ws.send(JSON.stringify({ type: 'error', sessionId: id, message: 'Dieser Chat läuft mit Claude – für OpenAI/Ollama bitte einen neuen Chat starten.' }));
  if (prevChat && !ext) return ws.send(JSON.stringify({ type: 'error', sessionId: id, message: `Dieser Chat läuft mit ${prevChat.provider}:${prevChat.model} – bitte oben dieses Modell wählen oder einen neuen Chat starten.` }));
  const baseCount = prevChat ? chatEvents(prevChat, splitAttachments, clip).length
    : resume ? (await getSessionMessages(resume).catch(() => [])).length : 0;
  const prev = runs.get(id);
  const r = { id, running: true, events: [], subs: prev?.subs || new Set(), cwd, baseCount, q: null };
  r.subs.add(ws);
  runs.set(id, r);
  ws.send(JSON.stringify({ type: 'started', sessionId: id, clientRef: m.clientRef }));
  broadcastRunning();
  emit(r, { k: 'user', text: String(m.text || ''), attachments, context: ctxLines.map((l) => l.slice(2)) });

  const mode = m.mode === 'plan' ? 'plan' : 'bypassPermissions';
  if (ext) {
    const ac = new AbortController();
    r.q = { interrupt: async () => ac.abort() };
    try {
      await runLlm({ id, resume: !!prevChat, modelId: m.model, prompt, cwd, plan: mode === 'plan', effort: EFFORTS.includes(m.effort) ? m.effort : '', systemPrompt: systemPromptAppend(), extraTools: pcLlmTools(pcs, mode === 'plan'), emit: (ev) => emit(r, ev), signal: ac.signal });
    } catch (e) { emit(r, { k: 'error', text: String(e?.message || e) }); }
    finally {
      r.running = false; r.q = null;
      emit(r, { k: 'end' });
      broadcastRunning();
      setTimeout(() => { if (runs.get(id) === r && !r.running) runs.delete(id); }, 15 * 60e3);
    }
    return;
  }
  try {
    r.q = query({
      prompt,
      options: {
        ...(resume ? { resume } : { sessionId: id }),
        cwd,
        model: m.model ? String(m.model) : undefined,
        permissionMode: mode,
        ...(EFFORTS.includes(m.effort) ? { effort: m.effort } : {}),
        ...(m.fast ? { settings: { fastMode: true } } : {}),
        allowDangerouslySkipPermissions: mode === 'bypassPermissions',
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        ...(pcs.length ? { mcpServers: { pc: pcMcpServer(pcs) } } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemPromptAppend() },
        stderr: (d) => process.stderr.write(`[claude ${id.slice(0, 8)}] ${d}`),
      },
    });
    for await (const msg of r.q) {
      if (msg.type === 'result') r.gotResult = true;
      for (const ev of liveToEvents(msg)) emit(r, ev);
    }
  } catch (e) {
    noteRunResult(false, String(e?.message || e));
    if (!r.gotResult) emit(r, { k: 'error', text: String(e?.message || e) });
  } finally {
    r.running = false; r.q = null;
    emit(r, { k: 'end' });
    broadcastRunning();
    setTimeout(() => { if (runs.get(id) === r && !r.running) runs.delete(id); }, 15 * 60e3);
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
const sockets = new Set();

function broadcastRunning() {
  const data = JSON.stringify({ type: 'running', ids: [...runs.values()].filter((r) => r.running).map((r) => r.id) });
  for (const ws of sockets) if (ws.readyState === 1) ws.send(data);
}

wss.on('connection', (ws, req) => {
  ws.token = tokenOf(req);
  ws.alive = true;
  sockets.add(ws);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('close', () => { sockets.delete(ws); for (const r of runs.values()) r.subs.delete(ws); });
  ws.on('message', async (raw) => {
    if (!getLoginSession(ws.token)) return ws.close(4001, 'unauthorized');
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'send') startRun(ws, m).catch((e) => ws.send(JSON.stringify({ type: 'error', message: String(e.message || e) })));
    else if (m.type === 'subscribe') {
      for (const r of runs.values()) r.subs.delete(ws);
      const r = runs.get(m.sessionId);
      if (r) {
        r.subs.add(ws);
        if (r.running) ws.send(JSON.stringify({ type: 'replay', sessionId: r.id, events: r.events, running: true }));
      }
    } else if (m.type === 'stop') {
      const r = runs.get(m.sessionId);
      if (r?.q) r.q.interrupt().catch(() => r.q?.close?.());
    }
  });
  ws.send(JSON.stringify({ type: 'running', ids: [...runs.values()].filter((r) => r.running).map((r) => r.id) }));
});

setInterval(() => {
  for (const ws of sockets) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25e3);

const server = http.createServer(app);
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname.startsWith('/browser')) {
    if (!BROWSER_UP || !originOk(req) || !getLoginSession(tokenOf(req))) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    const up = http.request({ host: BROWSER_UP.hostname, port: BROWSER_UP.port, method: 'GET', path: req.url, headers: browserHeaders(req) });
    up.on('upgrade', (r, upSock, upHead) => {
      let out = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < r.rawHeaders.length; i += 2) out += `${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}\r\n`;
      socket.write(`${out}\r\n`); if (upHead?.length) socket.write(upHead);
      upSock.pipe(socket).pipe(upSock);
      upSock.on('error', () => socket.destroy()); socket.on('error', () => upSock.destroy());
    });
    up.on('response', () => socket.destroy());
    up.on('error', () => socket.destroy());
    up.end(); return;
  }
  if (new URL(req.url, 'http://x').pathname === '/ws/pc') return pcUpgrade(req, socket, head);
  if (new URL(req.url, 'http://x').pathname === '/ws/term') {
    if (!originOk(req) || !getLoginSession(tokenOf(req))) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    return termUpgrade(req, socket, head);
  }
  if (new URL(req.url, 'http://x').pathname !== '/ws' || !originOk(req) || !getLoginSession(tokenOf(req))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

server.listen(PORT, HOST, () => console.log(`NovaClaude läuft auf http://${HOST}:${PORT}`));
