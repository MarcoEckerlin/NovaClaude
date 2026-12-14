// Small JSON-file persistence + auth helpers (users, login sessions, lockouts).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { verifySync } from 'otplib';

export const CONFIG_DIR = process.env.CW_CONFIG_DIR || '/etc/claude-web';
export const DATA_DIR = process.env.CW_DATA_DIR || '/var/lib/claude-web';

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
}

const USERS_FILE = path.join(CONFIG_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'login-sessions.json');

export const loadUsers = () => readJson(USERS_FILE, {});
export const saveUsers = (u) => writeJson(USERS_FILE, u);

const SESSION_IDLE_MS = Number(process.env.CW_SESSION_IDLE_HOURS || 72) * 3600e3;
const SESSION_MAX_MS = Number(process.env.CW_SESSION_MAX_DAYS || 14) * 86400e3;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let sessions = readJson(SESSIONS_FILE, {});
const persistSessions = () => writeJson(SESSIONS_FILE, sessions);

export function createLoginSession(username, meta) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  sessions[sha(token)] = { username, created: now, seen: now, ...meta };
  persistSessions();
  return token;
}

export function getLoginSession(token) {
  if (!token) return null;
  const key = sha(token);
  const s = sessions[key];
  if (!s) return null;
  const now = Date.now();
  const users = loadUsers();
  if (!users[s.username] || now - s.seen > SESSION_IDLE_MS || now - s.created > SESSION_MAX_MS
      || (users[s.username].sessionsValidAfter || 0) > s.created) {
    delete sessions[key]; persistSessions(); return null;
  }
  if (now - s.seen > 60e3) { s.seen = now; persistSessions(); }
  return s;
}

export function destroyLoginSession(token) {
  if (token && sessions[sha(token)]) { delete sessions[sha(token)]; persistSessions(); }
}

// Brute-force protection: per IP and per username, exponential lockout.
const failures = new Map();
function lockState(key) {
  const f = failures.get(key);
  if (!f) return 0;
  return f.until > Date.now() ? f.until - Date.now() : 0;
}
function registerFailure(key) {
  const f = failures.get(key) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 5) f.until = Date.now() + Math.min(2 ** (f.count - 5) * 60e3, 24 * 3600e3);
  failures.set(key, f);
}

const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 12);
const usedTotp = new Map(); // username -> last accepted totp (replay protection)

export async function checkLogin(username, password, totp, ip) {
  const keys = [`ip:${ip}`, `user:${username}`];
  const wait = Math.max(...keys.map(lockState));
  if (wait) return { ok: false, error: `Zu viele Fehlversuche. Bitte ${Math.ceil(wait / 60e3)} Min. warten.` };

  const user = loadUsers()[username];
  const pwOk = await bcrypt.compare(String(password || ''), user?.passwordHash || DUMMY_HASH);
  let totpOk = false;
  if (user && pwOk) {
    const token = String(totp || '').replace(/\s/g, '');
    try { totpOk = verifySync({ secret: user.totpSecret, token, epochTolerance: 30 }).valid; } catch { totpOk = false; }
    if (totpOk && usedTotp.get(username) === token) totpOk = false;
    if (totpOk) usedTotp.set(username, token);
  }
  if (!user || !pwOk || !totpOk) {
    keys.forEach(registerFailure);
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 400));
    return { ok: false, error: 'Login fehlgeschlagen.' };
  }
  keys.forEach((k) => failures.delete(k));
  return { ok: true };
}

// PIN login (Tailscale only, see isPinHost in server.mjs). Single-user: the PIN belongs to the one account that has it set.
export async function checkPin(pin, ip) {
  const keys = [`ip:${ip}`, 'pin'];
  const wait = Math.max(...keys.map(lockState));
  if (wait) return { ok: false, error: `Zu viele Fehlversuche. Bitte ${Math.ceil(wait / 60e3)} Min. warten.` };

  const [username, user] = Object.entries(loadUsers()).find(([, u]) => u.pinHash) || [];
  const ok = await bcrypt.compare(String(pin || ''), user?.pinHash || DUMMY_HASH);
  if (!user || !ok) {
    keys.forEach(registerFailure);
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 400));
    return { ok: false, error: 'PIN falsch.' };
  }
  keys.forEach((k) => failures.delete(k));
  return { ok: true, username };
}
