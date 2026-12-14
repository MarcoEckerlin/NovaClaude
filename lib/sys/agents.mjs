// Agent endpoint: a separate HTTPS listener (self-signed, pinned by the agents) that only speaks the agent protocol.
// The web UI stays on 127.0.0.1 behind tailscale serve; agents in the LAN reach this port instead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { SYS_DIR, load, save, rid, sha, safeEq, h, fail } from './common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AGENT_PY = path.join(ROOT, 'agent', 'sysagent.py');
const INSTALL_SH = path.join(ROOT, 'agent', 'install.sh');
const TLS_DIR = path.join(SYS_DIR, 'tls');
export const AGENT_PORT = Number(process.env.CW_AGENT_PORT || 8743);
const ONLINE_MS = 150e3;

const lanIps = () => Object.entries(os.networkInterfaces())
  .filter(([n]) => !/^(lo|tailscale|docker|br-|veth)/.test(n))
  .flatMap(([, a]) => a).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
const tsIps = () => (os.networkInterfaces().tailscale0 || []).filter((a) => a.family === 'IPv4').map((a) => a.address);

// ---------- TLS ----------
function ensureCert() {
  const key = path.join(TLS_DIR, 'key.pem'); const cert = path.join(TLS_DIR, 'cert.pem');
  if (!fs.existsSync(cert)) {
    fs.mkdirSync(TLS_DIR, { recursive: true, mode: 0o700 });
    const san = [...new Set([...lanIps(), ...tsIps(), '127.0.0.1'])].map((ip) => `IP:${ip}`).concat(`DNS:${os.hostname()}`).join(',');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650',
      '-subj', `/CN=${os.hostname()} sysagent`, '-addext', `subjectAltName=${san}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    fs.chmodSync(key, 0o600);
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert, 'utf8') };
}
const tls = ensureCert();
export const certPem = tls.cert.trim();
export const certPin = `sha256//${crypto.createHash('sha256').update(new crypto.X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')}`;

// ---------- Settings & state ----------
let settings = load('settings.json', {});
if (!settings.enrollToken) { settings.enrollToken = rid(18); save('settings.json', settings); }
export const getSettings = () => ({ ...settings, agentUrl: settings.agentUrl || `https://${lanIps()[0] || '127.0.0.1'}:${AGENT_PORT}` });
export function updateSettings(patch) {
  if (patch.rotateToken) settings.enrollToken = rid(18);
  if (typeof patch.agentUrl === 'string') {
    if (patch.agentUrl && !/^https:\/\/[a-zA-Z0-9.:[\]-]+$/.test(patch.agentUrl)) throw fail(400, 'Agent-Adresse muss wie https://host:port aussehen.');
    settings.agentUrl = patch.agentUrl || undefined;
  }
  save('settings.json', settings);
  return getSettings();
}
export function installScript(serverUrl) {
  return fs.readFileSync(INSTALL_SH, 'utf8').replaceAll('__SERVER__', serverUrl || getSettings().agentUrl).replaceAll('__CERT__', certPem).replaceAll('__PIN__', certPin);
}
export function installCommand() {
  const s = getSettings();
  return `curl -fsS -k --pinnedpubkey '${certPin}' ${s.agentUrl}/agent/install.sh | sudo bash -s -- ${s.enrollToken}`;
}

let agents = load('agents.json', {});
let jobs = load('jobs.json', []);
const persistAgents = (() => { let t; return () => { clearTimeout(t); t = setTimeout(() => save('agents.json', agents), 500); }; })();
const persistJobs = () => { jobs = jobs.slice(-1000); save('jobs.json', jobs); };
const waiters = new Map(); // agentId -> { res, timer }
const jobWaiters = new Map(); // jobId -> [resolve]

const pub = (a) => ({
  id: a.id, hostname: a.hostname, enrolled: a.enrolled, lastSeen: a.lastSeen, ip: a.ip, note: a.note || '',
  online: !!a.lastSeen && (Date.now() - a.lastSeen < ONLINE_MS || waiters.has(a.id)), facts: a.facts || null,
});
export const listAgents = () => Object.values(agents).map(pub);
export const getAgent = (id) => (agents[id] ? pub(agents[id]) : null);
export function removeAgent(id) {
  if (!agents[id]) throw fail(404, 'Unbekannter Agent');
  delete agents[id]; delete metrics[id]; save('agents.json', agents);
  const w = waiters.get(id); if (w) { clearTimeout(w.timer); w.res.status(401).end(); waiters.delete(id); }
}
export function setAgentNote(id, note) {
  if (!agents[id]) throw fail(404, 'Unbekannter Agent');
  agents[id].note = String(note || '').slice(0, 500); persistAgents();
}

// ---------- Jobs ----------
const JOB_KINDS = ['shell', 'update', 'reboot', 'shutdown', 'agent-update', 'facts', 'write-file', 'authorize-key'];
export function createJob(agentId, spec, by = 'ui') {
  if (!agents[agentId]) throw fail(404, 'Unbekannter Agent');
  if (!JOB_KINDS.includes(spec.kind)) throw fail(400, 'Unbekannte Auftragsart');
  if (spec.kind === 'shell' && !String(spec.command || '').trim()) throw fail(400, 'Befehl fehlt');
  const job = {
    id: rid(), agentId, kind: spec.kind, command: spec.command, path: spec.path, content: spec.content, mode: spec.mode, key: spec.key,
    timeout: Math.min(Number(spec.timeout) || 900, 7200), label: String(spec.label || '').slice(0, 120), by,
    state: 'queued', created: Date.now(),
  };
  jobs.push(job); persistJobs();
  flush(agentId);
  return pubJob(job);
}
const pubJob = (j) => ({ ...j, content: j.content ? `(${j.content.length} Zeichen)` : undefined });
export const listJobs = (agentId) => jobs.filter((j) => !agentId || j.agentId === agentId).slice(-100).reverse().map(pubJob);
export const getJob = (id) => { const j = jobs.find((x) => x.id === id); return j ? pubJob(j) : null; };

export function waitJob(jobId, ms = 600e3) {
  const j = jobs.find((x) => x.id === jobId);
  if (j && ['done', 'failed'].includes(j.state)) return Promise.resolve(pubJob(j));
  return new Promise((resolve) => {
    const list = jobWaiters.get(jobId) || []; list.push(resolve); jobWaiters.set(jobId, list);
    setTimeout(() => resolve(getJob(jobId)), ms);
  });
}
// Runs a job and returns it with its output, whether it succeeded or not (for interactive views like logs).
export async function execJob(agentId, spec, ms = 45e3) {
  const a = agents[agentId];
  if (!a) throw fail(404, 'Unbekannter Agent');
  if (!waiters.has(agentId) && Date.now() - (a.lastSeen || 0) > ONLINE_MS) throw fail(409, `${a.hostname} ist offline`);
  const j = createJob(agentId, { timeout: Math.ceil(ms / 1000), ...spec }, 'system');
  const r = await waitJob(j.id, ms);
  if (!['done', 'failed'].includes(r.state)) throw fail(504, 'Agent antwortet nicht rechtzeitig');
  return r;
}
export async function runJob(agentId, spec, ms) {
  const j = createJob(agentId, spec, 'system');
  const r = await waitJob(j.id, ms);
  if (r.state !== 'done') throw new Error(`Auftrag auf ${agents[agentId]?.hostname} fehlgeschlagen: ${String(r.output || r.state).slice(-500)}`);
  return r;
}

function flush(agentId) {
  const w = waiters.get(agentId);
  if (!w) return;
  const pending = jobs.filter((j) => j.agentId === agentId && j.state === 'queued');
  if (!pending.length) return;
  for (const j of pending) { j.state = 'running'; j.started = Date.now(); }
  persistJobs();
  clearTimeout(w.timer); waiters.delete(agentId);
  w.res.json({ jobs: pending.map(({ id, kind, command, path: p, content, mode, key, timeout }) => ({ id, kind, command, path: p, content, mode, key, timeout })) });
}

// Jobs handed out but never answered (agent restarted) are marked lost after their timeout.
setInterval(() => {
  let dirty = false;
  for (const j of jobs) {
    if (j.state === 'running' && Date.now() - j.started > (j.timeout + 120) * 1000) { j.state = 'failed'; j.output = 'Keine Rückmeldung vom Agenten'; dirty = true; }
  }
  if (dirty) persistJobs();
}, 60e3).unref();

// ---------- Agent HTTPS server ----------
const enrollFails = new Map();
function agentAuth(req) {
  const a = agents[String(req.headers['x-agent-id'] || '')];
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!a || !tok || !safeEq(a.secretHash, sha(tok))) throw fail(401, 'unauthorized');
  a.lastSeen = Date.now(); a.ip = req.socket.remoteAddress?.replace(/^::ffff:/, '');
  return a;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));

app.get('/agent/install.sh', (req, res) => res.type('text/x-shellscript').send(installScript()));
app.get(['/agent/sysagent.py', '/agent/v1/sysagent.py'], (req, res) => res.type('text/x-python').sendFile(AGENT_PY));

app.post('/agent/v1/enroll', h(async (req, res) => {
  const ip = req.socket.remoteAddress;
  const f = enrollFails.get(ip) || 0;
  if (f >= 10) throw fail(429, 'zu viele Versuche');
  if (!safeEq(String(req.body?.token || ''), settings.enrollToken)) { enrollFails.set(ip, f + 1); throw fail(403, 'Token ungültig'); }
  const machineId = String(req.body.machineId || '').slice(0, 64);
  const uuid = String(req.body.uuid || '').slice(0, 64);
  const hostname = String(req.body.hostname || '?').slice(0, 64);
  // Re-enrolling the same machine replaces its old identity. Cloned VMs often share /etc/machine-id,
  // so the hostname or SMBIOS UUID has to match as well.
  for (const [id, a] of Object.entries(agents)) {
    const aUuid = String(a.uuid || a.facts?.dmi?.product_uuid || '').toLowerCase();
    if (machineId && a.machineId === machineId && (uuid && aUuid ? aUuid === uuid : a.hostname === hostname)) delete agents[id];
  }
  const id = rid(); const secret = rid(32);
  agents[id] = { id, secretHash: sha(secret), hostname, machineId, uuid, enrolled: Date.now(), lastSeen: Date.now(), ip: ip?.replace(/^::ffff:/, '') };
  save('agents.json', agents);
  console.log(`agent enrolled ${agents[id].hostname} (${id}) from ${ip}`);
  res.json({ id, secret });
}));

export const AGENT_VERSION = (fs.readFileSync(AGENT_PY, 'utf8').match(/^VERSION = "([^"]+)"/m) || [])[1];
// Metrics history: one point per report, 24 h kept, persisted every few minutes.
let metrics = load('metrics.json', {});
setInterval(() => save('metrics.json', metrics), 300e3).unref();
function addMetric(id, f) {
  const root = (f.disks || []).find((d) => d.mount === '/') || (f.disks || [])[0];
  const io = Object.values(f.netIo || {}).reduce((s, x) => ({ rx: s.rx + x.rx, tx: s.tx + x.tx }), { rx: 0, tx: 0 });
  const list = metrics[id] || (metrics[id] = []);
  list.push({ t: Date.now(), cpu: f.cpuPct ?? null, load: f.cpu?.load?.[0] ?? null, mem: f.mem ? +(100 * (1 - f.mem.available / f.mem.total)).toFixed(1) : null,
    disk: root ? +(100 * (1 - root.free / root.size)).toFixed(1) : null, rx: io.rx, tx: io.tx });
  const cut = Date.now() - 24 * 3600e3;
  while (list.length && list[0].t < cut) list.shift();
}
export const getMetrics = (id) => metrics[id] || [];
const reportHooks = [];
export const onReport = (fn) => reportHooks.push(fn);

app.post('/agent/v1/report', h(async (req, res) => {
  const a = agentAuth(req);
  const f = req.body?.facts;
  if (f && typeof f === 'object') { a.facts = f; a.hostname = String(f.hostname || a.hostname).slice(0, 64); a.factsAt = Date.now(); addMetric(a.id, f); }
  persistAgents();
  for (const fn of reportHooks) try { fn(pub(a)); } catch { /* ignore */ }
  res.json({ ok: true, agentVersion: AGENT_VERSION });
}));

app.post('/agent/v1/poll', h(async (req, res) => {
  const a = agentAuth(req); persistAgents();
  const old = waiters.get(a.id); if (old) { clearTimeout(old.timer); old.res.json({ jobs: [] }); }
  const timer = setTimeout(() => { if (waiters.get(a.id)?.res === res) waiters.delete(a.id); res.json({ jobs: [] }); }, 25e3);
  waiters.set(a.id, { res, timer });
  res.on('close', () => { if (waiters.get(a.id)?.res === res) { clearTimeout(timer); waiters.delete(a.id); } });
  flush(a.id);
}));

app.post('/agent/v1/result', h(async (req, res) => {
  const a = agentAuth(req);
  const j = jobs.find((x) => x.id === req.body?.jobId && x.agentId === a.id);
  if (!j) throw fail(404, 'unbekannter Auftrag');
  j.code = Number(req.body.code); j.output = String(req.body.output || '').slice(-65536); j.state = j.code === 0 ? 'done' : 'failed'; j.finished = Date.now();
  persistJobs();
  for (const r of jobWaiters.get(j.id) || []) r(pubJob(j));
  jobWaiters.delete(j.id);
  res.json({ ok: true });
}));

app.use((req, res) => res.status(404).json({ error: 'not found' }));

export function startAgentServer() {
  const srv = https.createServer({ key: tls.key, cert: tls.cert }, app);
  srv.requestTimeout = 90e3;
  srv.listen(AGENT_PORT, process.env.CW_AGENT_HOST || '0.0.0.0', () => console.log(`Agent-Endpunkt auf https://0.0.0.0:${AGENT_PORT}`));
  srv.on('error', (e) => console.error('agent server:', e.message));
}
