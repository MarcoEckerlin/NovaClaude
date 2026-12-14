// External models (OpenAI, Ollama) as a small tool-using agent next to the Claude Agent SDK.
// Chats live in DATA_DIR/llm-chats/<uuid>.json in a neutral message format; ids are UUIDs like Claude sessions.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DATA_DIR, readJson, writeJson } from './store.mjs';
import { listPcs, pcInfo, pcOllamaFetch } from './pc.mjs';

const CONF_FILE = path.join(DATA_DIR, 'llm.json');
const CHAT_DIR = path.join(DATA_DIR, 'llm-chats');
fs.mkdirSync(CHAT_DIR, { recursive: true, mode: 0o700 });

const DEFAULTS = {
  openai: { key: '', baseUrl: 'https://api.openai.com/v1', models: '' },
  ollama: { baseUrl: 'http://127.0.0.1:11434', models: 'qwen3:27b', numCtx: 32768 },
  // MCP servers (stdio) whose tools the external models get; "web" = internet search via local SearXNG.
  mcp: {
    web: { enabled: true, command: process.execPath, args: [fileURLToPath(new URL('../mcp/web-mcp.mjs', import.meta.url))], env: { SEARXNG_URL: 'http://127.0.0.1:8888' } },
  },
};
export const PROVIDERS = { openai: 'OpenAI', ollama: 'Ollama', pcollama: 'Ollama auf PC' };
const MAX_STEPS = 50;

export function loadLlmConf() {
  const s = readJson(CONF_FILE, {}) || {};
  const mcp = { ...DEFAULTS.mcp };
  for (const [k, v] of Object.entries(s.mcp || {})) mcp[k] = { ...(DEFAULTS.mcp[k] || {}), ...v };
  return { openai: { ...DEFAULTS.openai, ...(s.openai || {}) }, ollama: { ...DEFAULTS.ollama, ...(s.ollama || {}) }, mcp };
}
const publicConf = (c) => {
  const { key, ...openai } = c.openai;
  return { openai: { ...openai, keySet: !!key }, ollama: c.ollama, mcp: Object.fromEntries(Object.entries(c.mcp).map(([k, v]) => [k, { enabled: !!v.enabled }])) };
};
// Only overrides go to disk, so defaults (paths, commands) can change with updates.
function saveConf(c) {
  const mcp = {};
  for (const [k, v] of Object.entries(c.mcp)) mcp[k] = DEFAULTS.mcp[k] ? { enabled: !!v.enabled } : v;
  writeJson(CONF_FILE, { openai: c.openai, ollama: c.ollama, mcp });
}

// ---------- MCP clients (kept alive between turns, restarted when the config changes or the process dies) ----------

const mcpClients = new Map(); // name -> { sig, client, tools }
async function mcpConnect(name, def) {
  const sig = JSON.stringify(def);
  const have = mcpClients.get(name);
  if (have?.sig === sig && have.alive) return have;
  if (have) { mcpClients.delete(name); have.client.close().catch(() => {}); }
  const client = new Client({ name: 'nova', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: def.command, args: def.args || [], env: { ...process.env, ...(def.env || {}) }, stderr: 'pipe' });
  const entry = { sig, client, alive: true, tools: [] };
  transport.onclose = () => { entry.alive = false; };
  await client.connect(transport);
  entry.tools = (await client.listTools()).tools || [];
  mcpClients.set(name, entry);
  return entry;
}

// Tools of all enabled MCP servers as { name, description, parameters, mcp } (errors are reported, not fatal).
// Some providers reject JSON-Schema meta keys.
function schemaOf(sch) { const { $schema, ...rest } = sch || {}; return rest.type ? rest : { type: 'object', properties: {} }; }
async function mcpTools(conf) {
  const out = [];
  const errors = [];
  for (const [name, def] of Object.entries(conf.mcp)) {
    if (!def.enabled) continue;
    try {
      const e = await mcpConnect(name, def);
      for (const t of e.tools) out.push({ name: t.name, description: t.description || '', parameters: schemaOf(t.inputSchema), mcp: name });
    } catch (err) { errors.push(`MCP-Server ${name}: ${err.message || err}`); }
  }
  return { tools: out, errors };
}

async function runMcpTool(server, name, args, signal) {
  try {
    const e = mcpClients.get(server);
    if (!e?.alive) throw new Error(`MCP-Server ${server} ist nicht verbunden`);
    const r = await e.client.callTool({ name, arguments: args }, undefined, { signal, timeout: 120000 });
    const text = (r.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
    return { text: cut(text || '(leer)'), isError: !!r.isError };
  } catch (err) { return { text: String(err.message || err), isError: true }; }
}
const splitList = (s) => String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

// "ollama:qwen3:27b" -> { provider: 'ollama', model: 'qwen3:27b' }
export function parseModel(id) {
  const m = /^(openai|ollama|pcollama):(.+)$/.exec(String(id || ''));
  if (!m) return null;
  // "pcollama:<pcId>/<modell>" = Ollama auf einem gekoppelten PC (durch den Desktop-Agent)
  if (m[1] === 'pcollama') { const [, pc, model] = /^([a-f0-9]{16})\/(.+)$/.exec(m[2]) || []; return pc ? { provider: 'pcollama', pc, model } : null; }
  return { provider: m[1], model: m[2] };
}

async function fetchJson(url, opts = {}, ms = 8000) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = null; }
  if (!r.ok) throw new Error(j?.error?.message || j?.error || `${r.status} ${t.slice(0, 200)}`);
  return j;
}

// Configured models plus whatever the provider reports (Ollama: installed models, OpenAI: chat models).
export async function listModels() {
  const c = loadLlmConf();
  const out = [];
  const errors = {};
  const ol = new Set(splitList(c.ollama.models));
  if (c.ollama.baseUrl) {
    try { for (const m of (await fetchJson(`${c.ollama.baseUrl}/api/tags`, {}, 4000)).models || []) ol.add(m.name); }
    catch (e) { errors.ollama = String(e.message || e); }
  }
  for (const m of ol) out.push({ id: `ollama:${m}`, provider: 'ollama', name: m });
  const oa = new Set(splitList(c.openai.models));
  if (c.openai.key && !oa.size) {
    try {
      const j = await fetchJson(`${c.openai.baseUrl}/models`, { headers: { authorization: `Bearer ${c.openai.key}` } });
      (j.data || []).map((m) => m.id).filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|instruct|embedding)/.test(id))
        .sort().reverse().slice(0, 25).forEach((id) => oa.add(id));
    } catch (e) { errors.openai = String(e.message || e); }
  }
  if (c.openai.key) for (const m of oa) out.push({ id: `openai:${m}`, provider: 'openai', name: m });
  for (const pc of listPcs()) for (const m of pc.ollama?.models || []) out.push({ id: `pcollama:${pc.id}/${m}`, provider: 'pcollama', name: `${m} (${pc.name})` });
  return { models: out, errors, openaiReady: !!c.openai.key };
}

// ---------- Chats ----------

const chatFile = (id) => path.join(CHAT_DIR, `${id}.json`);
export const loadChat = (id) => readJson(chatFile(id), null);
const saveChat = (c) => writeJson(chatFile(c.id), c);
export function deleteChat(id) { try { fs.unlinkSync(chatFile(id)); return true; } catch { return false; } }

export function listChats() {
  const out = [];
  for (const f of fs.readdirSync(CHAT_DIR)) {
    if (!f.endsWith('.json')) continue;
    const c = readJson(path.join(CHAT_DIR, f), null);
    if (!c) continue;
    const first = c.messages.find((m) => m.role === 'user');
    out.push({ id: c.id, title: c.title || first?.content || '', cwd: c.cwd, updated: c.updated, model: `${c.provider}:${c.model}` });
  }
  return out;
}

// Stored messages -> UI events (same shapes as historyToEvents in server.mjs).
export function chatEvents(c, splitAttachments, clip) {
  const out = [];
  for (const m of c.messages) {
    if (m.role === 'user') out.push({ k: 'user', ...splitAttachments(m.content) });
    else if (m.role === 'assistant') {
      if (m.content?.trim()) out.push({ k: 'text_final', text: m.content });
      for (const t of m.toolCalls || []) out.push({ k: 'tool', id: t.id, name: t.name, input: t.args });
    } else if (m.role === 'tool') out.push({ k: 'tool_result', id: m.toolCallId, is_error: !!m.isError, text: clip(m.content) });
  }
  return out;
}

// ---------- Tools ----------

const TOOLS = [
  { name: 'bash', write: true, description: 'Führt einen Shell-Befehl (bash) im Arbeitsordner aus und liefert stdout/stderr. sudo ist ohne Passwort erlaubt, ssh <alias> für eingetragene Maschinen.',
    parameters: { type: 'object', properties: { command: { type: 'string', description: 'Der Befehl' }, timeout: { type: 'integer', description: 'Sekunden, Standard 120, max. 600' } }, required: ['command'] } },
  { name: 'read_file', description: 'Liest eine Textdatei (mit Zeilennummern).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', description: 'Startzeile (1-basiert)' }, limit: { type: 'integer', description: 'Anzahl Zeilen, Standard 400' } }, required: ['path'] } },
  { name: 'list_dir', description: 'Listet einen Ordner auf.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', write: true, description: 'Schreibt eine Datei komplett neu (legt Ordner an).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'edit_file', write: true, description: 'Ersetzt in einer Datei einen eindeutigen Textabschnitt old durch new.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } }, required: ['path', 'old', 'new'] } },
];

const cut = (s, n = 30000) => (s.length > n ? `${s.slice(0, n / 2)}\n… (${s.length - n} Zeichen ausgelassen) …\n${s.slice(-n / 2)}` : s);

function runBash(command, cwd, timeoutS, signal) {
  return new Promise((resolve) => {
    const p = spawn('bash', ['-lc', command], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    const add = (d) => { if (out.length < 400000) out += d; };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const kill = () => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } };
    const t = setTimeout(() => { out += `\n[Abgebrochen nach ${timeoutS} s]`; kill(); }, timeoutS * 1000);
    signal.addEventListener('abort', kill, { once: true });
    p.on('close', (code) => { clearTimeout(t); signal.removeEventListener('abort', kill); resolve({ text: cut(out) || '(keine Ausgabe)', isError: code !== 0, code }); });
    p.on('error', (e) => { clearTimeout(t); resolve({ text: String(e.message), isError: true }); });
  });
}

async function runTool(name, args, cwd, signal) {
  const abs = (p) => path.resolve(cwd, String(p || '.').replace(/^~(?=\/|$)/, process.env.HOME || '/'));
  try {
    switch (name) {
      case 'bash': {
        const r = await runBash(String(args.command || ''), cwd, Math.min(Math.max(Number(args.timeout) || 120, 1), 600), signal);
        return { text: r.code ? `${r.text}\n[Exit-Code ${r.code}]` : r.text, isError: r.isError };
      }
      case 'read_file': {
        const lines = (await fsp.readFile(abs(args.path), 'utf8')).split('\n');
        const from = Math.max(Number(args.offset) || 1, 1);
        const n = Math.min(Number(args.limit) || 400, 2000);
        const part = lines.slice(from - 1, from - 1 + n).map((l, i) => `${String(from + i).padStart(5)}\t${l}`).join('\n');
        return { text: cut(part + (from - 1 + n < lines.length ? `\n… (${lines.length} Zeilen gesamt)` : '')) };
      }
      case 'list_dir': {
        const items = await fsp.readdir(abs(args.path), { withFileTypes: true });
        return { text: items.map((d) => (d.isDirectory() ? `${d.name}/` : d.name)).sort().join('\n') || '(leer)' };
      }
      case 'write_file': {
        const f = abs(args.path);
        await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f, String(args.content ?? ''));
        return { text: `Geschrieben: ${f}` };
      }
      case 'edit_file': {
        const f = abs(args.path);
        const s = await fsp.readFile(f, 'utf8');
        const n = s.split(String(args.old)).length - 1;
        if (n !== 1) return { text: n ? `old kommt ${n}× vor – eindeutiger wählen` : 'old nicht gefunden', isError: true };
        await fsp.writeFile(f, s.replace(String(args.old), () => String(args.new)));
        return { text: `Geändert: ${f}` };
      }
      default: return { text: `Unbekanntes Tool ${name}`, isError: true };
    }
  } catch (e) { return { text: String(e.message || e), isError: true }; }
}

// ---------- Provider adapters: neutral messages in, { text, toolCalls } out (streaming text via onDelta) ----------

async function* lines(body) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { yield buf.slice(0, i); buf = buf.slice(i + 1); }
  }
  if (buf) yield buf;
}

async function httpError(r) {
  const t = await r.text();
  let msg = t.slice(0, 500);
  try { const j = JSON.parse(t); msg = j.error?.message || j.error || msg; } catch { /* raw */ }
  return new Error(`${r.status}: ${msg}`);
}

async function callOpenAI(conf, model, messages, tools, { effort, signal, onDelta }) {
  const body = {
    model, stream: true,
    messages: messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      if (m.role === 'assistant') {
        return { role: 'assistant', content: m.content || null,
          ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) } : {}) };
      }
      return { role: m.role, content: m.content };
    }),
  };
  if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  if (effort && /^(o\d|gpt-5)/.test(model)) body.reasoning_effort = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' }[effort];
  const r = await fetch(`${conf.baseUrl}/chat/completions`, {
    method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${conf.key}` },
  });
  if (!r.ok) throw await httpError(r);
  let text = '';
  const calls = [];
  for await (const line of lines(r.body)) {
    if (!line.startsWith('data:')) continue;
    const d = line.slice(5).trim();
    if (d === '[DONE]') break;
    let j; try { j = JSON.parse(d); } catch { continue; }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    const delta = j.choices?.[0]?.delta || {};
    if (delta.content) { text += delta.content; onDelta(delta.content); }
    for (const tc of delta.tool_calls || []) {
      const c = calls[tc.index ?? 0] ||= { id: '', name: '', args: '' };
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.args += tc.function.arguments;
    }
  }
  return { text, toolCalls: calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${Date.now()}_${i}`, name: c.name, args: parseArgs(c.args) })) };
}

async function callOllama(conf, model, messages, tools, { signal, onDelta }) {
  const body = {
    model, stream: true, options: { num_ctx: Number(conf.numCtx) || 32768 },
    messages: messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
      if (m.role === 'assistant') return { role: 'assistant', content: m.content || '', ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((t) => ({ function: { name: t.name, arguments: t.args } })) } : {}) };
      return { role: m.role, content: m.content };
    }),
  };
  if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const r = await (conf.fetch || fetch)(`${conf.baseUrl}/api/chat`, { method: 'POST', signal, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw await httpError(r);
  let text = '';
  const toolCalls = [];
  for await (const line of lines(r.body)) {
    if (!line.trim()) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.error) throw new Error(j.error);
    const msg = j.message || {};
    if (msg.content) { text += msg.content; onDelta(msg.content); }
    for (const tc of msg.tool_calls || []) {
      toolCalls.push({ id: `call_${Date.now()}_${toolCalls.length}`, name: tc.function?.name, args: typeof tc.function?.arguments === 'string' ? parseArgs(tc.function.arguments) : (tc.function?.arguments || {}) });
    }
  }
  // Older qwen3 builds leak the reasoning into the text.
  text = text.replace(/<think>[\s\S]*?<\/think>\s*/g, '');
  return { text, toolCalls };
}

function parseArgs(s) { try { return s ? JSON.parse(s) : {}; } catch { return { _raw: s }; } }

// ---------- Run one turn ----------

export async function runLlm({ id, resume, modelId, prompt, cwd, plan, effort, systemPrompt, extraTools = [], emit, signal }) {
  const pm = parseModel(modelId);
  const conf = loadLlmConf();
  if (pm.provider === 'openai' && !conf.openai.key) throw new Error('Kein OpenAI-API-Key hinterlegt (Einstellungen → Weitere Modelle).');
  const chat = (resume && loadChat(id)) || { id, created: Date.now(), messages: [] };
  Object.assign(chat, { provider: pm.provider, model: pm.pc ? `${pm.pc}/${pm.model}` : pm.model, cwd, updated: Date.now() });
  const mt = await mcpTools(conf);
  for (const e of mt.errors) emit({ k: 'error', text: e });
  const tools = [...TOOLS.filter((t) => !plan || !t.write), ...extraTools, ...mt.tools.filter((t) => !TOOLS.some((b) => b.name === t.name))];
  const extraOf = new Map(extraTools.map((t) => [t.name, t]));
  if (pm.provider === 'pcollama') {
    const pc = pcInfo(pm.pc);
    if (!pc) throw new Error('Der PC für dieses Modell ist nicht mehr gekoppelt.');
    conf.pcollama = { baseUrl: `http://pc-${pc.name}`, numCtx: conf.ollama.numCtx, fetch: pcOllamaFetch(pm.pc) };
  }
  const mcpOf = new Map(mt.tools.map((t) => [t.name, t.mcp]));
  const sys = [
    `Du bist "NovaClaude", ein Assistent mit Werkzeugen auf einem Linux-Server (Modell ${pm.model} über ${PROVIDERS[pm.provider]}). Heute ist ${new Date().toLocaleDateString('de-DE')}.`,
    `Arbeitsordner: ${cwd}. Nutze die Tools, um Aufgaben wirklich auszuführen, statt nur Befehle vorzuschlagen. Prüfe Ergebnisse. Antworte auf Deutsch.`,
    mcpOf.has('web_search') ? 'Du hast Internetzugang: Für aktuelle Fakten, Preise, Versionen, Nachrichten oder alles, was du nicht sicher weißt, suche mit web_search und lies relevante Treffer mit fetch_url. Nenne die Quellen (URLs) in der Antwort.' : '',
    plan ? 'NUR-PLANEN-MODUS: Ändere nichts. Lies und untersuche nur, dann beschreibe einen Plan.' : '',
    systemPrompt,
  ].filter(Boolean).join('\n\n');
  chat.messages.push({ role: 'user', content: prompt });
  saveChat(chat);
  emit({ k: 'init', model: modelId, cwd });

  const raw = pm.provider === 'openai' ? callOpenAI : callOllama;
  const via = pm.provider === 'pcollama' ? `Ollama auf ${pcInfo(pm.pc)?.name || 'PC'}` : PROVIDERS[pm.provider];
  // Node's fetch only says "fetch failed"; name the provider, address and real cause instead.
  const call = (c, ...rest) => raw(c, ...rest).catch((e) => {
    if (e?.name === 'AbortError' || e?.message !== 'fetch failed') throw e;
    const why = e.cause?.code === 'ECONNREFUSED' ? 'Verbindung abgelehnt – läuft dort ein Server?' : (e.cause?.code || e.cause?.message || 'keine Verbindung');
    throw new Error(`${PROVIDERS[pm.provider]} unter ${c.baseUrl} nicht erreichbar (${why}). Adresse prüfen unter Einstellungen → Weitere Modelle.`);
  });
  const t0 = Date.now();
  let steps = 0;
  let ok = true;
  let error;
  try {
    while (steps < MAX_STEPS) {
      steps++;
      const res = await call(conf[pm.provider], pm.model, [{ role: 'system', content: sys }, ...chat.messages], tools, { effort, signal, onDelta: (t) => emit({ k: 'delta', text: t }) });
      chat.messages.push({ role: 'assistant', content: res.text, ...(res.toolCalls.length ? { toolCalls: res.toolCalls } : {}) });
      saveChat(chat);
      if (res.text.trim()) emit({ k: 'text_final', text: res.text });
      if (!res.toolCalls.length) break;
      for (const tc of res.toolCalls) emit({ k: 'tool', id: tc.id, name: tc.name, input: tc.args });
      for (const tc of res.toolCalls) {
        const out = signal.aborted ? { text: 'Abgebrochen', isError: true } : (extraOf.has(tc.name) ? await extraOf.get(tc.name).run(tc.args, signal) : mcpOf.has(tc.name) ? await runMcpTool(mcpOf.get(tc.name), tc.name, tc.args, signal) : await runTool(tc.name, tc.args, cwd, signal));
        chat.messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: out.text, ...(out.isError ? { isError: true } : {}) });
        emit({ k: 'tool_result', id: tc.id, is_error: !!out.isError, text: out.text.length > 4000 ? `${out.text.slice(0, 4000)}\n…` : out.text });
      }
      chat.updated = Date.now();
      saveChat(chat);
      if (signal.aborted) throw new Error('Abgebrochen');
    }
    if (steps >= MAX_STEPS) { ok = false; error = `Nach ${MAX_STEPS} Schritten angehalten.`; }
  } catch (e) {
    ok = false;
    error = signal.aborted ? undefined : String(e.message || e);
  }
  chat.updated = Date.now();
  saveChat(chat);
  emit({ k: 'result', ok, ms: Date.now() - t0, turns: steps, via: `${via} · ${pm.model}`, error });
}

// ---------- Routes ----------

export function llmRoutes(app) {
  app.get('/api/llm/models', async (req, res) => res.json(await listModels()));
  app.get('/api/llm/config', (req, res) => res.json(publicConf(loadLlmConf())));
  app.put('/api/llm/config', (req, res) => {
    const b = req.body || {};
    const cur = loadLlmConf();
    const url = (v, fallback) => {
      const s = String(v ?? fallback).trim().replace(/\/+$/, '');
      if (s && !/^https?:\/\/[^\s]+$/.test(s)) throw new Error(`Ungültige Adresse: ${s}`);
      return s;
    };
    try {
      const next = {
        openai: {
          baseUrl: url(b.openai?.baseUrl, cur.openai.baseUrl) || DEFAULTS.openai.baseUrl,
          models: String(b.openai?.models ?? cur.openai.models).slice(0, 2000),
          key: b.openai?.clearKey ? '' : (typeof b.openai?.key === 'string' && b.openai.key.trim() ? b.openai.key.trim().slice(0, 300) : cur.openai.key),
        },
        ollama: {
          baseUrl: url(b.ollama?.baseUrl, cur.ollama.baseUrl),
          models: String(b.ollama?.models ?? cur.ollama.models).slice(0, 2000),
          numCtx: Math.min(Math.max(Number(b.ollama?.numCtx ?? cur.ollama.numCtx) || 32768, 2048), 262144),
        },
      };
      next.mcp = cur.mcp;
      for (const [k, v] of Object.entries(b.mcp || {})) if (next.mcp[k] && typeof v?.enabled === 'boolean') next.mcp[k].enabled = v.enabled;
      saveConf(next);
      res.json(publicConf(next));
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
}
