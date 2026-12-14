// Shared helpers for the system management module (inventory, agents, Proxmox, SSH/SFTP).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, readJson, writeJson } from '../store.mjs';

export const SYS_DIR = path.join(DATA_DIR, 'sys');
fs.mkdirSync(SYS_DIR, { recursive: true, mode: 0o700 });

export const sysFile = (name) => path.join(SYS_DIR, name);
export const load = (name, fallback) => readJson(sysFile(name), fallback);
export const save = (name, data) => writeJson(sysFile(name), data);

export const rid = (n = 9) => crypto.randomBytes(n).toString('base64url');
export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Wraps async route handlers so thrown errors become JSON responses.
export const h = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!res.headersSent) res.status(e.status || 500).json({ error: String(e.message || e) });
  }
};
export const fail = (status, message) => Object.assign(new Error(message), { status });

export const normMac = (m) => String(m || '').toLowerCase().trim();
