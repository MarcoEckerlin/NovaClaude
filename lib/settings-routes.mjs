// Settings page API, account management and password reset by e-mail.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { DATA_DIR, readJson, writeJson, loadUsers, saveUsers, createLoginSession } from './store.mjs';
import { loadSettings, saveSettings, publicSettings } from './settings.mjs';
import { sendMail, mailConfigured } from './mail.mjs';

const RESET_FILE = path.join(DATA_DIR, 'resets.json');
const RESET_TTL = 30 * 60e3;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const TIMER_DROPIN = '/etc/systemd/system/claude-system-update.timer.d/schedule.conf';

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 60e3, maxBuffer: 4e6, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() }));
});
const sudo = (...args) => run('sudo', ['-n', ...args]);

// Tiny in-memory rate limiter: max `n` hits per `windowMs` per key.
const hits = new Map();
function limited(key, n, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= n) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list); return false;
}

const loadResets = () => {
  const r = readJson(RESET_FILE, {}) || {};
  const now = Date.now();
  for (const k of Object.keys(r)) if (r[k].exp < now) delete r[k];
  return r;
};

function pwError(pw) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Das Passwort muss mindestens 12 Zeichen haben.';
  if (pw.length > 200) return 'Das Passwort ist zu lang.';
  return '';
}

// ---------- Public: forgot / reset password ----------
export function publicRoutes(app, clientIp) {
  app.post('/api/password/forgot', async (req, res) => {
    const ident = String(req.body?.username || '').trim().toLowerCase().slice(0, 100);
    res.json({ ok: true }); // identical answer whether or not the account exists
    if (!ident || limited(`fp-ip:${clientIp(req)}`, 5, 15 * 60e3) || limited(`fp-id:${ident}`, 3, 3600e3)) return;
    try {
      const settings = loadSettings();
      if (!mailConfigured(settings) || !settings.baseUrl) { console.log('password reset requested, but SMTP or base URL is not configured'); return; }
      const users = loadUsers();
      const name = Object.keys(users).find((u) => u.toLowerCase() === ident || (users[u].email || '').toLowerCase() === ident);
      const email = name && users[name].email;
      if (!email) return;
      const token = crypto.randomBytes(32).toString('base64url');
      const resets = loadResets();
      for (const k of Object.keys(resets)) if (resets[k].username === name) delete resets[k];
      resets[sha(token)] = { username: name, exp: Date.now() + RESET_TTL };
      writeJson(RESET_FILE, resets);
      const link = `${settings.baseUrl.replace(/\/$/, '')}/#reset=${token}`;
      await sendMail({
        to: email, subject: 'NovaClaude: Passwort zurücksetzen',
        text: `Hallo ${name},\n\nfür dein Konto bei NovaClaude wurde ein neues Passwort angefordert.\nDieser Link ist 30 Minuten gültig und nur einmal verwendbar:\n\n${link}\n\nDie Anmeldung braucht danach weiterhin deinen 2FA-Code.\nWenn du das nicht warst, ignoriere diese Mail.\n`,
      }, settings);
      console.log(`password reset mail sent user=${name}`);
    } catch (e) { console.log(`password reset mail failed: ${e.message}`); }
  });

  app.post('/api/password/reset', async (req, res) => {
    if (limited(`rs-ip:${clientIp(req)}`, 10, 15 * 60e3)) return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut.' });
    const { token, password } = req.body || {};
    const err = pwError(password);
    if (err) return res.status(400).json({ error: err });
    const resets = loadResets();
    const key = sha(String(token || ''));
    const entry = resets[key];
    if (!entry) return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen.' });
    const users = loadUsers();
    if (!users[entry.username]) return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen.' });
    users[entry.username].passwordHash = await bcrypt.hash(password, 12);
    users[entry.username].sessionsValidAfter = Date.now();
    saveUsers(users);
    delete resets[key]; writeJson(RESET_FILE, resets);
    console.log(`password reset done user=${entry.username}`);
    res.json({ ok: true });
  });
}

// ---------- Authenticated: settings, account, system ----------
async function systemInfo() {
  const [timer, upgradable, status] = await Promise.all([
    run('systemctl', ['show', 'claude-system-update.timer', '-p', 'ActiveState,NextElapseUSecRealtime,LastTriggerUSec']),
    run('sh', ['-c', 'apt list --upgradable 2>/dev/null | tail -n +2']),
    Promise.resolve(readJson('/var/lib/claude-update/status.json', null)),
  ]);
  const t = Object.fromEntries(timer.out.split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const svc = await run('systemctl', ['is-active', 'claude-system-update.service']);
  const failed = await run('systemctl', ['--failed', '--no-legend', '--plain']);
  const [d] = (await run('df', ['-B1', '--output=size,used,avail', '/'])).out.split('\n').slice(1);
  const [size, used, avail] = (d || '').trim().split(/\s+/).map(Number);
  let log = '';
  try { log = fs.readFileSync('/var/log/claude-system-update.log', 'utf8').split('\n').slice(-40).join('\n'); } catch { /* none yet */ }
  return {
    hostname: os.hostname(), uptime: os.uptime(), load: os.loadavg(), cpus: os.cpus().length,
    mem: { total: os.totalmem(), free: os.freemem() }, disk: { size, used, avail },
    kernel: os.release(), reboot: fs.existsSync('/var/run/reboot-required'),
    failedUnits: failed.out ? failed.out.split('\n').map((l) => l.split(/\s+/)[0]) : [],
    upgradable: upgradable.out ? upgradable.out.split('\n').filter(Boolean).map((l) => l.split('/')[0]) : [],
    update: {
      timerActive: t.ActiveState === 'active', next: t.NextElapseUSecRealtime || '', last: t.LastTriggerUSec || '',
      running: svc.out === 'active' || svc.out === 'activating', status, log,
    },
  };
}

async function applyUpdateSchedule(u) {
  const dropin = `[Timer]\nOnCalendar=\nOnCalendar=*-*-* ${u.time}:00\n`;
  let r = await run('sudo', ['-n', 'mkdir', '-p', path.dirname(TIMER_DROPIN)]);
  if (r.ok) r = await new Promise((resolve) => {
    const p = execFile('sudo', ['-n', 'tee', TIMER_DROPIN], (err) => resolve({ ok: !err, out: err ? String(err.message) : '' }));
    p.stdin.end(dropin);
  });
  if (!r.ok) return r;
  await sudo('systemctl', 'daemon-reload');
  return sudo('systemctl', u.enabled ? 'enable' : 'disable', '--now', 'claude-system-update.timer');
}

export function authedRoutes(app) {
  const bad = (res, msg) => res.status(400).json({ error: msg });

  app.get('/api/settings', async (req, res) => {
    const s = loadSettings();
    const me = loadUsers()[req.user] || {};
    res.json({ settings: publicSettings(s), account: { username: req.user, email: me.email || '' }, mailConfigured: mailConfigured(s) });
  });

  app.put('/api/settings', async (req, res) => {
    const b = req.body || {};
    const cur = loadSettings();
    const next = structuredClone(cur);
    if (b.baseUrl !== undefined) {
      const v = String(b.baseUrl).trim().replace(/\/$/, '');
      if (v) { try { const u = new URL(v); if (!/^https?:$/.test(u.protocol)) throw 0; next.baseUrl = u.origin; } catch { return bad(res, 'Ungültige Adresse (z. B. https://192.168.1.5).'); } } else next.baseUrl = '';
    }
    if (b.smtp) {
      const m = b.smtp;
      const port = Number(m.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return bad(res, 'Ungültiger SMTP-Port.');
      if (!['starttls', 'ssl', 'none'].includes(m.security)) return bad(res, 'Ungültige Verschlüsselung.');
      for (const k of ['from', 'to']) if (m[k] && !EMAIL_RE.test(String(m[k]).replace(/^.*<(.+)>$/, '$1').trim())) return bad(res, `Ungültige E-Mail-Adresse bei „${k === 'from' ? 'Absender' : 'Empfänger'}“.`);
      next.smtp = {
        host: String(m.host || '').trim().slice(0, 200), port, security: m.security,
        user: String(m.user || '').slice(0, 200), from: String(m.from || '').trim(), to: String(m.to || '').trim(),
        pass: typeof m.pass === 'string' && m.pass !== '' ? m.pass.slice(0, 500) : cur.smtp.pass, // empty = keep
      };
      if (m.clearPass) next.smtp.pass = '';
    }
    if (b.notify) {
      for (const k of Object.keys(next.notify)) if (typeof b.notify[k] === 'boolean') next.notify[k] = b.notify[k];
    }
    let scheduleChanged = false;
    if (b.update) {
      const t = String(b.update.time ?? next.update.time);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return bad(res, 'Ungültige Uhrzeit.');
      const en = typeof b.update.enabled === 'boolean' ? b.update.enabled : next.update.enabled;
      scheduleChanged = t !== cur.update.time || en !== cur.update.enabled;
      next.update = { enabled: en, time: t };
    }
    if (scheduleChanged) {
      const r = await applyUpdateSchedule(next.update);
      if (!r.ok) return res.status(500).json({ error: `Zeitplan konnte nicht gesetzt werden: ${r.out}` });
    }
    saveSettings(next);
    res.json({ settings: publicSettings(next), mailConfigured: mailConfigured(next) });
  });

  app.post('/api/settings/smtp-test', async (req, res) => {
    const s = loadSettings();
    const to = loadUsers()[req.user]?.email || s.smtp.to;
    try {
      await sendMail({ to, subject: 'NovaClaude: Test-Mail', text: 'Der SMTP-Versand von NovaClaude funktioniert.' }, s);
      res.json({ ok: true, to });
    } catch (e) { res.status(502).json({ error: `Senden fehlgeschlagen: ${e.message}` }); }
  });

  app.put('/api/account', (req, res) => {
    const email = String(req.body?.email || '').trim();
    if (email && !EMAIL_RE.test(email)) return bad(res, 'Ungültige E-Mail-Adresse.');
    const users = loadUsers();
    if (email) users[req.user].email = email; else delete users[req.user].email;
    saveUsers(users);
    res.json({ ok: true });
  });

  app.post('/api/account/password', async (req, res) => {
    if (limited(`pw:${req.user}`, 5, 15 * 60e3)) return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut.' });
    const { current, password } = req.body || {};
    const users = loadUsers();
    if (!(await bcrypt.compare(String(current || ''), users[req.user].passwordHash))) return bad(res, 'Das aktuelle Passwort ist falsch.');
    const err = pwError(password); if (err) return bad(res, err);
    users[req.user].passwordHash = await bcrypt.hash(password, 12);
    users[req.user].sessionsValidAfter = Date.now();
    saveUsers(users);
    // keep this device signed in
    const token = createLoginSession(req.user, { ip: req.ip, ua: String(req.headers['user-agent'] || '').slice(0, 200) });
    res.setHeader('Set-Cookie', `cw_session=${token}; Path=/; Max-Age=${14 * 86400}; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}`);
    res.json({ ok: true });
  });

  app.post('/api/account/pin', async (req, res) => {
    if (limited(`pin:${req.user}`, 5, 15 * 60e3)) return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut.' });
    const { current, pin } = req.body || {};
    const users = loadUsers();
    if (!users[req.user].pinHash || !(await bcrypt.compare(String(current || ''), users[req.user].pinHash))) return bad(res, 'Die aktuelle PIN ist falsch.');
    if (!/^\d{6,12}$/.test(String(pin || ''))) return bad(res, 'Die PIN muss aus 6 bis 12 Ziffern bestehen.');
    users[req.user].pinHash = await bcrypt.hash(String(pin), 12);
    saveUsers(users);
    res.json({ ok: true });
  });

  app.post('/api/account/logout-all', (req, res) => {
    const users = loadUsers();
    users[req.user].sessionsValidAfter = Date.now() + 1; // also ends this session
    saveUsers(users);
    res.json({ ok: true });
  });

  app.get('/api/system', async (req, res) => res.json(await systemInfo()));

  app.get('/api/connectors', async (req, res) => {
    const r = await run(path.join(os.homedir(), '.local/bin/claude'), ['mcp', 'list'], { timeout: 45e3, cwd: os.homedir() });
    const items = r.out.split('\n').map((l) => l.match(/^(.+?): (\S+) - (.+)$/)).filter(Boolean)
      .map(([, name, url, state]) => ({ name: name.replace(/^claude\.ai /, ''), url, ok: /✔|Connected/.test(state), state: state.replace(/^[✔✘!⚠]\s*/, ''), account: name.startsWith('claude.ai ') }));
    res.json({ items });
  });

  app.post('/api/system/update-run', async (req, res) => {
    const r = await sudo('systemctl', 'start', '--no-block', 'claude-system-update.service');
    if (!r.ok) return res.status(500).json({ error: r.out });
    res.json({ ok: true });
  });
}
