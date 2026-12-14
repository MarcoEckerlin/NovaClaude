// SSH terminal (WebSocket ↔ ssh2 PTY) and SFTP browser on a shared, pooled connection per target.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import ssh2 from 'ssh2';
import { load, save, rid, fail } from './common.mjs';

const { Client } = ssh2;
let known = load('known_hosts.json', {});
const adhoc = new Map(); // id -> { host, port, user, password, label, last }
let hostsApi = null; // { loadHosts, keyFile }
export const initTerminal = (api) => { hostsApi = api; };

const SELF_KEY = path.join(os.homedir(), '.ssh', 'keys', 'claude-web_local-self');
function ensureSelfKey() {
  if (!fs.existsSync(SELF_KEY)) {
    fs.mkdirSync(path.dirname(SELF_KEY), { recursive: true, mode: 0o700 });
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `claude-web-terminal@${os.hostname()}`, '-f', SELF_KEY]);
  }
  const ak = path.join(os.homedir(), '.ssh', 'authorized_keys');
  const pub = fs.readFileSync(`${SELF_KEY}.pub`, 'utf8').trim();
  const cur = fs.existsSync(ak) ? fs.readFileSync(ak, 'utf8') : '';
  if (!cur.includes(pub)) fs.appendFileSync(ak, `${cur && !cur.endsWith('\n') ? '\n' : ''}from="127.0.0.1,::1" ${pub}\n`, { mode: 0o600 });
}

export function targets() {
  const list = [{ id: 'local', name: `Dieser Server (${os.hostname()})`, host: '127.0.0.1', user: os.userInfo().username, kind: 'local' }];
  for (const h of hostsApi.loadHosts()) list.push({ id: `host:${h.alias}`, name: h.alias, host: h.host, user: h.user, port: h.port, note: h.note, kind: 'host' });
  for (const [id, a] of adhoc) list.push({ id: `adhoc:${id}`, name: a.label, host: a.host, user: a.user, port: a.port, kind: 'adhoc' });
  return list;
}

function connOpts(target) {
  if (target === 'local') { ensureSelfKey(); return { host: '127.0.0.1', port: 22, username: os.userInfo().username, privateKey: fs.readFileSync(SELF_KEY) }; }
  if (target.startsWith('host:')) {
    const hst = hostsApi.loadHosts().find((x) => x.alias === target.slice(5));
    if (!hst) throw fail(404, 'Unbekannte Maschine');
    return { host: hst.host, port: hst.port, username: hst.user, privateKey: fs.readFileSync(hostsApi.keyFile(hst.alias)) };
  }
  if (target.startsWith('adhoc:')) {
    const a = adhoc.get(target.slice(6));
    if (!a) throw fail(404, 'Verbindung abgelaufen – bitte neu verbinden');
    a.last = Date.now();
    return { host: a.host, port: a.port, username: a.user, password: a.password, tryKeyboard: true };
  }
  throw fail(400, 'Unbekanntes Ziel');
}

// Trust on first use: the fingerprint is stored the first time and must match afterwards.
function hostVerifier(host, port) {
  return (key) => {
    const fp = crypto.createHash('sha256').update(key).digest('base64');
    const k = `${host}:${port}`;
    if (!known[k]) { known[k] = fp; save('known_hosts.json', known); return true; }
    return known[k] === fp;
  };
}
export function forgetHostKey(host, port) { delete known[`${host}:${port}`]; save('known_hosts.json', known); }

const pool = new Map(); // target -> { client, ready, sftp, refs, last }
function connect(target) {
  const ex = pool.get(target);
  if (ex && !ex.closed) { ex.last = Date.now(); return ex; }
  const o = connOpts(target);
  const client = new Client();
  const entry = { client, refs: 0, last: Date.now(), closed: false, sftp: null };
  entry.ready = new Promise((resolve, reject) => {
    client.on('ready', resolve);
    client.on('error', (e) => {
      entry.closed = true; pool.delete(target);
      reject(fail(502, /verification failed/i.test(e.message) ? `Hostschlüssel von ${o.host} hat sich geändert! Verbindung abgelehnt.` : `SSH: ${e.message}`));
    });
    client.on('keyboard-interactive', (n, i, l, prompts, finish) => finish(prompts.map(() => o.password || '')));
  });
  client.on('close', () => { entry.closed = true; if (pool.get(target) === entry) pool.delete(target); });
  client.connect({ ...o, readyTimeout: 15e3, keepaliveInterval: 20e3, hostVerifier: hostVerifier(o.host, o.port) });
  pool.set(target, entry);
  return entry;
}
setInterval(() => {
  for (const [t, e] of pool) if (!e.refs && Date.now() - e.last > 5 * 60e3) { e.client.end(); pool.delete(t); }
  for (const [id, a] of adhoc) if (Date.now() - a.last > 60 * 60e3 && !pool.has(`adhoc:${id}`)) adhoc.delete(id);
}, 60e3).unref();

async function sftpOf(target) {
  const e = connect(target);
  await e.ready;
  if (!e.sftp) {
    e.sftp = new Promise((resolve, reject) => e.client.sftp((err, s) => {
      if (err) { e.sftp = null; return reject(fail(502, `SFTP: ${err.message}`)); }
      s.on('close', () => { e.sftp = null; });
      resolve(s);
    }));
  }
  e.last = Date.now();
  return e.sftp;
}
const p = (fn) => new Promise((resolve, reject) => fn((err, v) => (err ? reject(fail(400, err.message)) : resolve(v))));

export async function execOn(target, cmd, stdin) {
  const e = connect(target); await e.ready;
  return new Promise((resolve, reject) => e.client.exec(cmd, (err, st) => {
    if (err) return reject(fail(502, err.message));
    let out = ''; st.on('data', (d) => { out += d; }); st.stderr.on('data', (d) => { out += d; });
    st.on('close', (code) => resolve({ code, out }));
    if (stdin != null) st.end(stdin);
  }));
}
export const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

export function addAdhoc(b) {
  const a = { host: String(b.host || '').trim(), port: Number(b.port || 22), user: String(b.user || '').trim(), password: String(b.password || ''), last: Date.now() };
  if (!/^[a-zA-Z0-9.:-]{1,253}$/.test(a.host) || !/^[a-zA-Z_][\w.-]{0,31}$/.test(a.user) || !(a.port > 0 && a.port < 65536)) throw fail(400, 'Host, Port oder Benutzer ungültig');
  a.label = `${a.user}@${a.host}${a.port !== 22 ? `:${a.port}` : ''}`;
  const id = rid(6); adhoc.set(id, a);
  return { id: `adhoc:${id}`, name: a.label };
}

// ---------- SFTP API ----------
const MODE_DIR = 0o040000; const MODE_LNK = 0o120000; const MODE_FMT = 0o170000;
export async function list(target, dir) {
  const s = await sftpOf(target);
  const real = await p((cb) => s.realpath(dir || '.', cb));
  const items = await p((cb) => s.readdir(real, cb));
  const out = await Promise.all(items.map(async (it) => {
    const fmt = it.attrs.mode & MODE_FMT;
    let type = fmt === MODE_DIR ? 'dir' : fmt === MODE_LNK ? 'link' : 'file';
    if (type === 'link') {
      try { const st = await p((cb) => s.stat(path.posix.join(real, it.filename), cb)); type = (st.mode & MODE_FMT) === MODE_DIR ? 'dirlink' : 'filelink'; } catch { /* dangling */ }
    }
    return { name: it.filename, type, size: it.attrs.size, mtime: it.attrs.mtime * 1000, mode: (it.attrs.mode & 0o7777).toString(8).padStart(4, '0'), uid: it.attrs.uid, gid: it.attrs.gid };
  }));
  out.sort((a, b) => (/dir/.test(b.type) - /dir/.test(a.type)) || a.name.localeCompare(b.name));
  return { path: real, items: out };
}
export async function download(target, file, res) {
  const s = await sftpOf(target);
  const st = await p((cb) => s.stat(file, cb));
  if ((st.mode & MODE_FMT) === MODE_DIR) throw fail(400, 'Ordner können nicht direkt geladen werden');
  res.setHeader('Content-Length', st.size);
  res.attachment(path.posix.basename(file));
  const rs = s.createReadStream(file);
  rs.on('error', () => res.destroy());
  rs.pipe(res);
}
export async function upload(target, dir, files) {
  const s = await sftpOf(target);
  for (const f of files) {
    const dest = path.posix.join(dir, path.posix.basename(f.originalname.replace(/\\/g, '/')));
    await p((cb) => s.fastPut(f.path, dest, cb)).finally(() => fs.promises.rm(f.path, { force: true }));
  }
}
export async function readText(target, file) {
  const s = await sftpOf(target);
  const st = await p((cb) => s.stat(file, cb));
  if (st.size > 2 * 1024 * 1024) throw fail(400, 'Datei ist größer als 2 MB');
  const buf = await p((cb) => s.readFile(file, cb));
  if (buf.includes(0)) throw fail(400, 'Binärdatei – bitte herunterladen');
  return { content: buf.toString('utf8'), mode: (st.mode & 0o7777).toString(8) };
}
export async function writeText(target, file, content) {
  const s = await sftpOf(target);
  await p((cb) => s.writeFile(file, Buffer.from(String(content), 'utf8'), cb));
}
export async function mkdir(target, dir) { const s = await sftpOf(target); await p((cb) => s.mkdir(dir, cb)); }
export async function rename(target, from, to) { const s = await sftpOf(target); await p((cb) => s.rename(from, to, cb)); }
export async function chmod(target, file, mode) {
  if (!/^[0-7]{3,4}$/.test(String(mode))) throw fail(400, 'Rechte als Oktalzahl, z. B. 644');
  const s = await sftpOf(target); await p((cb) => s.chmod(file, parseInt(mode, 8), cb));
}
export async function remove(target, file) {
  if (!file || file === '/' || !file.startsWith('/')) throw fail(400, 'Ungültiger Pfad');
  const r = await execOn(target, `rm -rf -- ${shq(file)}`);
  if (r.code !== 0) throw fail(400, r.out.trim() || 'Löschen fehlgeschlagen');
}

// ---------- Terminal over WebSocket ----------
// PROMPT_COMMAND emits OSC 7 with the working directory, so the SFTP panel can follow the shell (like MobaXterm).
const SHELL_CMD = `if [ -x /bin/bash ]; then PROMPT_COMMAND='printf "\\033]7;%s\\007" "$PWD"' exec /bin/bash -l; else exec "\${SHELL:-/bin/sh}" -l; fi`;

export function handleTerminal(ws) {
  let stream = null; let entry = null;
  const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'open' && !stream) {
      try {
        entry = connect(String(m.target)); entry.refs++;
        await entry.ready;
        const pty = { term: 'xterm-256color', cols: Math.min(Number(m.cols) || 80, 500), rows: Math.min(Number(m.rows) || 24, 200) };
        const cb = (err, st) => {
          if (err) return send({ type: 'error', message: err.message });
          stream = st;
          st.on('data', (d) => send({ type: 'data', d: d.toString('utf8') }));
          st.stderr.on('data', (d) => send({ type: 'data', d: d.toString('utf8') }));
          st.on('close', () => { send({ type: 'exit' }); ws.close(); });
          send({ type: 'ready' });
        };
        if (m.follow === false) entry.client.shell(pty, cb); else entry.client.exec(SHELL_CMD, { pty }, cb);
      } catch (e) { send({ type: 'error', message: e.message }); ws.close(); }
    } else if (m.type === 'data' && stream) stream.write(String(m.d));
    else if (m.type === 'resize' && stream) stream.setWindow(Math.min(Number(m.rows) || 24, 200), Math.min(Number(m.cols) || 80, 500), 0, 0);
  });
  ws.on('close', () => { try { stream?.end(); } catch { /* closed */ } if (entry) { entry.refs--; entry.last = Date.now(); } });
}
