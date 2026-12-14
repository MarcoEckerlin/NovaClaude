// Verbindung zum NovaClaude-Server: ausgehender WebSocket (/ws/pc), Aufträge ausführen, automatisch neu verbinden.
'use strict';
const os = require('node:os');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { OPS, summarize, ollamaModels } = require('./tools');

function osName() {
  const p = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform] || process.platform;
  if (process.platform === 'win32') { const b = Number(os.release().split('.')[2]); return `${p} ${b >= 22000 ? '11' : '10'} (${os.arch()})`; }
  return `${p} ${os.release()} (${os.arch()})`;
}

async function pair(server, code, name) {
  const r = await fetch(`${server.replace(/\/+$/, '')}/pc/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: name || os.hostname(), os: osName() }), signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Server antwortet mit ${r.status}`);
  return j; // { id, token, name }
}

class Agent extends EventEmitter {
  constructor({ getConfig, confirm, version }) {
    super();
    this.getConfig = getConfig; this.confirm = confirm; this.version = version;
    this.ws = null; this.state = 'aus'; this.retry = 0; this.timer = null; this.running = new Map(); this.stopped = true;
  }

  setState(s, detail = '') { this.state = s; this.detail = detail; this.emit('state', { state: s, detail }); }

  start() {
    this.stopped = false;
    clearTimeout(this.timer);
    const cfg = this.getConfig();
    if (!cfg.server || !cfg.token) return this.setState('nicht gekoppelt');
    try { this.ws?.terminate(); } catch { /* */ }
    const url = `${cfg.server.replace(/\/+$/, '').replace(/^http/, 'ws')}/ws/pc`;
    this.setState('verbinde', url);
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${cfg.token}` }, handshakeTimeout: 15000, maxPayload: 64 * 1024 * 1024 });
    this.ws = ws;
    let alive = true;
    const hb = setInterval(() => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch { /* */ } }, 30000);
    ws.on('pong', () => { alive = true; });
    ws.on('open', () => { this.retry = 0; this.setState('verbunden', cfg.server); this.sendInfo(); });
    ws.on('unexpected-response', (req, res) => {
      if (res.statusCode === 401) { this.setState('abgelehnt', 'Der Server kennt diesen PC nicht mehr – bitte neu koppeln.'); this.stopped = true; this.emit('unpaired'); }
    });
    ws.on('message', (raw) => this.onMessage(raw));
    ws.on('error', (e) => this.emit('log', `Verbindung: ${e.message}`));
    ws.on('close', (code) => {
      clearInterval(hb);
      for (const ac of this.running.values()) ac.abort();
      this.running.clear();
      if (this.ws !== ws) return;
      if (code === 4003) { this.setState('entkoppelt', 'Auf dem Server entfernt – bitte neu koppeln.'); this.stopped = true; this.emit('unpaired'); return; }
      if (this.stopped) return this.state === 'abgelehnt' || this.setState('aus');
      const wait = Math.min(30000, 2000 * 2 ** this.retry++);
      this.setState('getrennt', `Neuer Versuch in ${Math.round(wait / 1000)} s`);
      this.timer = setTimeout(() => this.start(), wait);
    });
  }

  stop() { this.stopped = true; clearTimeout(this.timer); try { this.ws?.close(); } catch { /* */ } this.ws = null; this.setState('aus'); }

  send(m) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)); }

  async sendInfo() {
    const cfg = this.getConfig();
    this.send({ t: 'hello', os: osName(), version: this.version, paused: !!cfg.paused, folders: cfg.folders.map(summarize), ollama: await ollamaModels(cfg) });
  }

  async onMessage(raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'unpaired') { this.stopped = true; this.emit('unpaired'); return; }
    if (m.t === 'cancel') { this.running.get(m.id)?.abort(); return; }
    if (m.t !== 'call') return;
    const cfg = this.getConfig();
    const op = OPS[m.op];
    const ac = new AbortController();
    this.running.set(m.id, ac);
    const t0 = Date.now();
    try {
      if (cfg.paused && m.op !== 'tree') throw new Error('Der Agent ist am PC pausiert.');
      if (!op) throw new Error(`Unbekannter Auftrag ${m.op}`);
      const data = await op(cfg, m.args || {}, {
        signal: ac.signal,
        chunk: (d) => this.send({ t: 'chunk', id: m.id, data: d }),
        confirm: (q) => this.confirm(q),
      });
      this.send({ t: 'res', id: m.id, ok: true, data });
      if (m.op !== 'tree') this.emit('activity', { time: Date.now(), op: m.op, detail: describe(m), ok: !data?.isError, ms: Date.now() - t0 });
    } catch (e) {
      this.send({ t: 'res', id: m.id, ok: false, error: String(e.message || e) });
      this.emit('activity', { time: Date.now(), op: m.op, detail: describe(m), ok: false, error: String(e.message || e) });
    } finally { this.running.delete(m.id); }
  }
}

function describe(m) {
  const a = m.args || {};
  if (m.op === 'shell') return `${a.command} (in ${a.cwd})`;
  if (m.op === 'ollama') return `Ollama ${a.body?.model || a.path}`;
  return [a.path, a.pattern].filter(Boolean).join(' · ');
}

module.exports = { Agent, pair, osName };
