// Desktop-Agent: PCs mit der NovaClaude-Desktop-App koppeln sich mit einem Einmal-Code und halten danach einen
// ausgehenden WebSocket (/ws/pc) offen. Darüber führt der Server Werkzeuge in den freigegebenen Ordnern des PCs aus
// (Shell, Dateien, Suche, Projekt-Infos) und erreicht ein lokales Ollama. Die Rechte (lesen/nachfragen/voll)
// erzwingt der Agent auf dem PC selbst.
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { DATA_DIR, readJson, writeJson } from './store.mjs';

const PCS_FILE = path.join(DATA_DIR, 'pcs.json');
export const DESKTOP_DOWNLOAD = 'https://github.com/MarcoEckerlin/NovaClaude/releases';
const PAIR_TTL = 10 * 60e3;

const loadPcs = () => readJson(PCS_FILE, []) || [];
const savePcs = (l) => writeJson(PCS_FILE, l);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

const live = new Map(); // pcId -> { ws, info, calls: Map<n, {resolve, reject, onChunk}> }
const pairCodes = new Map(); // code -> expires
let pairFails = { n: 0, since: Date.now() };
let seq = 0;

export const pcRef = (id) => `pc:${id}`;
export const isPcRef = (m) => /^pc:[a-f0-9]{16}$/.test(String(m || ''));
export const pcIdOf = (m) => String(m).slice(3);
export function pcInfo(id) {
  const p = loadPcs().find((x) => x.id === id);
  if (!p) return null;
  const l = live.get(id);
  return { id: p.id, name: p.name, os: l?.info.os || p.os, online: !!l, lastSeen: l ? Date.now() : p.lastSeen, created: p.created,
    version: l?.info.version || p.version, paused: !!l?.info.paused, folders: l?.info.folders || p.folders || [], ollama: l?.info.ollama || null };
}
export const listPcs = () => loadPcs().map((p) => pcInfo(p.id));

// ---------- RPC to the agent ----------

export function pcCall(id, op, args = {}, { signal, timeout = 660e3, onChunk } = {}) {
  const l = live.get(id);
  if (!l) return Promise.reject(new Error(`PC „${pcInfo(id)?.name || id}“ ist nicht verbunden (Desktop-App gestartet?).`));
  const n = ++seq;
  return new Promise((resolve, reject) => {
    const done = (fn, v) => { clearTimeout(t); signal?.removeEventListener('abort', abort); l.calls.delete(n); fn(v); };
    const abort = () => { try { l.ws.send(JSON.stringify({ t: 'cancel', id: n })); } catch { /* closed */ } done(reject, new Error('Abgebrochen')); };
    const t = setTimeout(() => done(reject, new Error('Zeitüberschreitung beim PC-Agent')), timeout);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    l.calls.set(n, { resolve: (v) => done(resolve, v), reject: (e) => done(reject, e), onChunk });
    l.ws.send(JSON.stringify({ t: 'call', id: n, op, args }));
  });
}

// fetch()-ähnliche Antwort für Ollama auf dem PC (NDJSON-Stream durch den Tunnel).
export function pcOllamaFetch(id) {
  return async (url, opts = {}) => {
    const queue = []; let wake = null; let done = false; let failure = null; let result = null;
    const notify = () => { const w = wake; wake = null; w?.(); };
    const next = () => new Promise((r) => { wake = r; });
    pcCall(id, 'ollama', { path: new URL(url, 'http://x').pathname, body: opts.body ? JSON.parse(opts.body) : null },
      { signal: opts.signal, onChunk: (d) => { queue.push(Buffer.from(d, 'utf8')); notify(); } })
      .then((r) => { result = r; done = true; notify(); }, (e) => { failure = e; done = true; notify(); });
    while (!queue.length && !done) await next();
    if (failure && !queue.length) throw failure;
    const status = result?.status || 200;
    const body = (async function* () {
      for (;;) {
        if (queue.length) { yield queue.shift(); continue; }
        if (done) { if (failure) throw failure; return; }
        await next();
      }
    })();
    return { ok: status < 400, status, body, text: async () => result?.text || '' };
  };
}

// ---------- Werkzeuge (gleich für Claude per MCP und für OpenAI/Ollama) ----------

const P = (type, description, required = false) => ({ type, description, required });
export const PC_TOOLS = [
  { name: 'project_info', op: 'project', write: false,
    description: 'Überblick über ein Projekt auf dem PC: Typ/Sprache, git-Branch und -Status, letzte Commits, Skripte (Start/Test/Build), README-Anfang, oberste Dateien. Zuerst aufrufen.',
    params: { path: P('string', 'Projektordner auf dem PC', true) } },
  { name: 'shell', op: 'shell', write: true,
    description: 'Führt einen Befehl auf dem PC aus (Windows: PowerShell, sonst bash) und liefert die Ausgabe. Nur in freigegebenen Ordnern.',
    params: { command: P('string', 'Der Befehl', true), cwd: P('string', 'Arbeitsordner auf dem PC', true), timeout: P('integer', 'Sekunden, Standard 120, max. 600') } },
  { name: 'read_file', op: 'read', write: false, description: 'Liest eine Textdatei auf dem PC (mit Zeilennummern).',
    params: { path: P('string', 'Datei', true), offset: P('integer', 'Startzeile (1-basiert)'), limit: P('integer', 'Anzahl Zeilen, Standard 400') } },
  { name: 'list_dir', op: 'list', write: false, description: 'Listet einen Ordner auf dem PC auf (Ordner mit /, Dateien mit Größe).',
    params: { path: P('string', 'Ordner', true) } },
  { name: 'find_files', op: 'find', write: false, description: 'Sucht Dateien per Glob-Muster (z. B. **/*.ts, src/**/test_*.py). Ignoriert node_modules, .git, dist usw.',
    params: { path: P('string', 'Startordner', true), pattern: P('string', 'Glob-Muster', true) } },
  { name: 'search', op: 'search', write: false, description: 'Durchsucht Dateiinhalte per regulärem Ausdruck (wie grep -rn). Liefert Datei:Zeile:Text.',
    params: { path: P('string', 'Startordner', true), pattern: P('string', 'Regulärer Ausdruck', true), glob: P('string', 'Nur Dateien, die passen (z. B. *.js)'), ignore_case: P('boolean', 'Groß/klein ignorieren') } },
  { name: 'write_file', op: 'write', write: true, description: 'Schreibt eine Datei auf dem PC komplett neu (legt Ordner an).',
    params: { path: P('string', 'Datei', true), content: P('string', 'Inhalt', true) } },
  { name: 'edit_file', op: 'edit', write: true, description: 'Ersetzt in einer Datei auf dem PC einen eindeutigen Textabschnitt old durch new (replace_all für alle Vorkommen).',
    params: { path: P('string', 'Datei', true), old: P('string', 'Bisheriger Text', true), new: P('string', 'Neuer Text', true), replace_all: P('boolean', 'Alle Vorkommen ersetzen') } },
];

const pcParam = (pcs) => P('string', `Ziel-PC (${pcs.map((p) => p.name).join(', ')}), nur nötig bei mehreren PCs`);
function resolvePc(pcs, ref) {
  if (pcs.length === 1 && !ref) return pcs[0];
  const r = String(ref || '').toLowerCase();
  return pcs.find((p) => p.name.toLowerCase() === r || p.id === r) || (pcs.length === 1 ? pcs[0] : null);
}
async function runPcTool(pcs, def, args, signal) {
  const pc = resolvePc(pcs, args.pc);
  if (!pc) return { text: `Unbekannter PC „${args.pc || ''}“. Verfügbar: ${pcs.map((p) => p.name).join(', ')}`, isError: true };
  const { pc: _, ...rest } = args;
  try {
    const r = await pcCall(pc.id, def.op, rest, { signal });
    return { text: String(r?.text ?? ''), isError: !!r?.isError };
  } catch (e) { return { text: String(e.message || e), isError: true }; }
}

const jsonSchema = (params) => ({
  type: 'object',
  properties: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, { type: v.type, description: v.description }])),
  required: Object.entries(params).filter(([, v]) => v.required).map(([k]) => k),
});
const zodShape = (params) => Object.fromEntries(Object.entries(params).map(([k, v]) => {
  let s = v.type === 'integer' ? z.number().int() : v.type === 'boolean' ? z.boolean() : z.string();
  s = s.describe(v.description);
  return [k, v.required ? s : s.optional()];
}));

// Für den eigenen Agent-Loop (OpenAI/Ollama): pc_* Tools mit run().
export function pcLlmTools(pcs, plan) {
  if (!pcs.length) return [];
  return PC_TOOLS.filter((d) => !plan || !d.write).map((d) => {
    const params = pcs.length > 1 ? { ...d.params, pc: pcParam(pcs) } : d.params;
    return { name: `pc_${d.name}`, description: `[PC] ${d.description}`, parameters: jsonSchema(params), run: (args, signal) => runPcTool(pcs, d, args || {}, signal) };
  });
}

// Für Claude (Agent SDK): In-Process-MCP-Server „pc“ → Tools mcp__pc__*.
export function pcMcpServer(pcs) {
  return createSdkMcpServer({
    name: 'pc', version: '1.0.0',
    tools: PC_TOOLS.map((d) => {
      const params = pcs.length > 1 ? { ...d.params, pc: pcParam(pcs) } : d.params;
      return tool(d.name, `[PC] ${d.description}`, zodShape(params), async (args) => {
        const r = await runPcTool(pcs, d, args || {});
        return { content: [{ type: 'text', text: r.text || '(keine Ausgabe)' }], ...(r.isError ? { isError: true } : {}) };
      }, { annotations: { readOnlyHint: !d.write, destructiveHint: d.write } });
    }),
  });
}

export function pcContextLine(pc, p) {
  const f = (pc.folders || []).find((x) => p && (p === x.path || p.startsWith(`${x.path}/`)));
  const mode = { read: 'nur lesen', ask: 'Änderungen nach Rückfrage am PC', full: 'voller Zugriff' }[f?.mode] || '';
  return `PC „${pc.name}“ (${pc.os || 'Desktop'}${mode ? `, ${mode}` : ''}): ${p || 'freigegebene Ordner'}`;
}
export const PC_HINT = 'Ordner auf PCs liegen NICHT auf diesem Server: Erreiche sie ausschließlich über die PC-Tools (Claude: mcp__pc__*, sonst pc_*), z. B. zuerst project_info, dann read_file/search/edit_file/shell. Eingebaute Bash/Read/Edit laufen auf dem Server. Pfade auf dem PC mit / schreiben. Bei „nachfragen“ muss der Nutzer am PC bestätigen – wird abgelehnt, nicht erneut versuchen, sondern nachfragen.';

// Für den Ordner-Picker: /api/tree?machine=pc:<id>
export const pcTree = (id, p) => pcCall(id, 'tree', { path: p || '' }, { timeout: 20e3 });

// ---------- Routen + WebSocket ----------

export function pcPublicRoutes(app) {
  // Kopplung durch die Desktop-App (ohne Login-Cookie, nur mit Einmal-Code).
  app.post('/pc/pair', express.json({ limit: '16kb' }), (req, res) => {
    if (Date.now() - pairFails.since > PAIR_TTL) pairFails = { n: 0, since: Date.now() };
    if (pairFails.n >= 20) return res.status(429).json({ error: 'Zu viele Fehlversuche – bitte später erneut.' });
    const code = String(req.body?.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const exp = pairCodes.get(code);
    if (!exp || exp < Date.now()) { pairFails.n++; return res.status(403).json({ error: 'Code ungültig oder abgelaufen.' }); }
    pairCodes.delete(code);
    const id = crypto.randomBytes(8).toString('hex');
    const token = crypto.randomBytes(32).toString('hex');
    const name = String(req.body?.name || 'PC').replace(/[^\w .-]/g, '').trim().slice(0, 40) || 'PC';
    const list = loadPcs();
    list.push({ id, name, os: String(req.body?.os || '').slice(0, 60), tokenHash: sha(token), created: Date.now(), lastSeen: Date.now() });
    savePcs(list);
    res.json({ id, token: `${id}.${token}`, name });
  });
}

export function pcRoutes(app) {
  app.get('/api/pcs', (req, res) => res.json({ pcs: listPcs(), download: DESKTOP_DOWNLOAD }));
  app.post('/api/pcs/pair', (req, res) => {
    for (const [c, e] of pairCodes) if (e < Date.now()) pairCodes.delete(c);
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = Array.from(crypto.randomBytes(8), (b) => abc[b % abc.length]).join('');
    pairCodes.set(code, Date.now() + PAIR_TTL);
    res.json({ code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresIn: PAIR_TTL / 1000, download: DESKTOP_DOWNLOAD });
  });
  app.put('/api/pcs/:id', (req, res) => {
    const list = loadPcs(); const p = list.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'Unbekannter PC' });
    const name = String(req.body?.name || '').replace(/[^\w .-]/g, '').trim().slice(0, 40);
    if (name) p.name = name;
    savePcs(list); res.json(pcInfo(p.id));
  });
  app.delete('/api/pcs/:id', (req, res) => {
    savePcs(loadPcs().filter((x) => x.id !== req.params.id));
    const l = live.get(req.params.id);
    if (l) { try { l.ws.send(JSON.stringify({ t: 'unpaired' })); } catch { /* */ } l.ws.close(4003, 'unpaired'); }
    res.json({ ok: true });
  });
}

const pcWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

function authPc(req) {
  const m = /^Bearer ([a-f0-9]{16})\.([a-f0-9]{64})$/.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const p = loadPcs().find((x) => x.id === m[1]);
  if (!p || !crypto.timingSafeEqual(Buffer.from(p.tokenHash), Buffer.from(sha(m[2])))) return null;
  return p;
}

export function pcUpgrade(req, socket, head) {
  const p = authPc(req);
  if (!p) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  pcWss.handleUpgrade(req, socket, head, (ws) => {
    const old = live.get(p.id);
    if (old) old.ws.close(4000, 'replaced');
    const l = { ws, info: { os: p.os, folders: p.folders || [] }, calls: new Map(), alive: true };
    live.set(p.id, l);
    ws.on('pong', () => { l.alive = true; });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'hello' || m.t === 'info') {
        l.info = { ...l.info, os: String(m.os || l.info.os || '').slice(0, 60), version: String(m.version || '').slice(0, 20), paused: !!m.paused,
          folders: (Array.isArray(m.folders) ? m.folders : []).slice(0, 50).map((f) => ({ path: String(f.path || '').slice(0, 500), name: String(f.name || '').slice(0, 100), mode: ['read', 'ask', 'full'].includes(f.mode) ? f.mode : 'read', kind: String(f.kind || '').slice(0, 60), branch: String(f.branch || '').slice(0, 100) })),
          ollama: m.ollama?.models ? { models: m.ollama.models.slice(0, 100).map(String) } : null };
        const list = loadPcs(); const rec = list.find((x) => x.id === p.id);
        if (rec) { Object.assign(rec, { os: l.info.os, version: l.info.version, folders: l.info.folders, lastSeen: Date.now() }); savePcs(list); }
      } else if (m.t === 'res') {
        const c = l.calls.get(m.id);
        if (c) (m.ok ? c.resolve(m.data) : c.reject(new Error(m.error || 'Fehler auf dem PC')));
      } else if (m.t === 'chunk') {
        l.calls.get(m.id)?.onChunk?.(String(m.data || ''));
      }
    });
    ws.on('close', () => {
      if (live.get(p.id) === l) live.delete(p.id);
      for (const c of l.calls.values()) c.reject(new Error('Verbindung zum PC getrennt'));
      const list = loadPcs(); const rec = list.find((x) => x.id === p.id);
      if (rec) { rec.lastSeen = Date.now(); savePcs(list); }
    });
    ws.send(JSON.stringify({ t: 'welcome', id: p.id, name: p.name }));
  });
}

setInterval(() => {
  for (const l of live.values()) {
    if (!l.alive) { l.ws.terminate(); continue; }
    l.alive = false; try { l.ws.ping(); } catch { /* closed */ }
  }
}, 25e3).unref();
