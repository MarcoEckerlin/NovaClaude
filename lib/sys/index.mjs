// Routes of the system management area (/api/sys/*) and the terminal WebSocket (/ws/term).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { h, fail } from './common.mjs';
import * as ag from './agents.mjs';
import * as px from './proxmox.mjs';
import * as inv from './inventory.mjs';
import * as term from './terminal.mjs';
import * as disc from './discovery.mjs';
import * as net from './netinfo.mjs';
import * as scans from './scans.mjs';

const UNIT = /^[\w@.:-]{1,120}$/;
const servicesCmd = "systemctl list-units --type=service --all --no-legend --plain --no-pager; echo '@@FILES@@'; systemctl list-unit-files --type=service --no-legend --no-pager";
function parseServices(out) {
  const [units, files] = String(out).split('@@FILES@@');
  const enabled = Object.fromEntries((files || '').split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p[0]?.endsWith('.service')).map((p) => [p[0], p[1]]));
  return units.split('\n').map((l) => l.trim().replace(/^●\s*/, '').split(/\s+/)).filter((p) => p[0]?.endsWith('.service') && p.length >= 4)
    .map((p) => ({ unit: p[0], load: p[1], active: p[2], sub: p[3], description: p.slice(4).join(' '), enabled: enabled[p[0]] || '' }));
}
function logsCmd(b) {
  const a = ['journalctl', '--no-pager', '-o', 'short-iso', '-n', String(Math.min(Math.max(Number(b.lines) || 200, 10), 5000))];
  if (b.unit) { if (!UNIT.test(b.unit)) throw fail(400, 'Ungültiger Dienstname'); a.push('-u', b.unit); }
  if (b.kernel) a.push('-k');
  if (b.priority && /^[0-7]$/.test(String(b.priority))) a.push('-p', String(b.priority));
  if (b.since && /^[\w :.-]{1,30}$/.test(b.since)) a.push('--since', `'${b.since}'`);
  if (b.boot) a.push('-b');
  if (b.grep) a.push('-g', `'${String(b.grep).replace(/'/g, '')}'`);
  return a.join(' ');
}

export function mountSys(app, api) {
  term.initTerminal(api);
  ag.startAgentServer();
  ag.onReport((a) => disc.ingestAgent(a));
  // Keep the Proxmox cache warm so the inventory can place VMs even without a node agent.
  const warm = () => { if (px.getConfig().hasSecret) px.overview(true).catch(() => {}); };
  setInterval(warm, 120e3).unref(); setTimeout(warm, 3e3);

  // ---------- Inventory ----------
  app.get('/api/sys/inventory', h(async (req, res) => res.json({ ...inv.inventory(), types: inv.ASSET_TYPES, proxmox: px.getConfig().hasSecret })));
  app.get('/api/sys/inventory.csv', h(async (req, res) => {
    res.attachment(`inventar-${new Date().toISOString().slice(0, 10)}.csv`).type('text/csv; charset=utf-8').send(`﻿${inv.csv()}`);
  }));
  app.post('/api/sys/assets', h(async (req, res) => res.json(inv.upsertAsset(req.body || {}))));
  app.put('/api/sys/assets/:id', h(async (req, res) => res.json(inv.upsertAsset(req.body || {}, req.params.id))));
  app.delete('/api/sys/assets/:id', h(async (req, res) => { inv.deleteAsset(req.params.id); res.json({ ok: true }); }));

  // ---------- Agents ----------
  app.get('/api/sys/agents/setup', h(async (req, res) => res.json({ ...ag.getSettings(), command: ag.installCommand(), pin: ag.certPin, port: ag.AGENT_PORT, version: ag.AGENT_VERSION })));
  app.put('/api/sys/agents/setup', h(async (req, res) => { ag.updateSettings(req.body || {}); res.json({ ...ag.getSettings(), command: ag.installCommand() }); }));
  app.get('/api/sys/agents/:id', h(async (req, res) => {
    const a = ag.getAgent(req.params.id); if (!a) throw fail(404, 'Unbekannter Agent');
    res.json({ ...a, placement: inv.placementOf(a), jobs: ag.listJobs(a.id) });
  }));
  app.put('/api/sys/agents/:id', h(async (req, res) => { ag.setAgentNote(req.params.id, req.body?.note); res.json({ ok: true }); }));
  app.delete('/api/sys/agents/:id', h(async (req, res) => { ag.removeAgent(req.params.id); res.json({ ok: true }); }));
  app.get('/api/sys/agents/:id/metrics', h(async (req, res) => res.json({ points: ag.getMetrics(req.params.id) })));
  app.post('/api/sys/agents/:id/logs', h(async (req, res) => {
    const j = await ag.execJob(req.params.id, { kind: 'shell', command: logsCmd(req.body || {}), label: 'Logs' }, 45e3);
    res.json({ output: j.output, code: j.code });
  }));
  app.get('/api/sys/agents/:id/services', h(async (req, res) => {
    const j = await ag.execJob(req.params.id, { kind: 'shell', command: servicesCmd, label: 'Dienste' }, 30e3);
    res.json({ services: parseServices(j.output) });
  }));
  app.post('/api/sys/agents/:id/service', h(async (req, res) => {
    const { unit, action } = req.body || {};
    if (!UNIT.test(String(unit || ''))) throw fail(400, 'Ungültiger Dienstname');
    if (!['start', 'stop', 'restart', 'reload', 'enable', 'disable', 'status'].includes(action)) throw fail(400, 'Ungültige Aktion');
    const cmd = action === 'status' ? `systemctl status --no-pager -l -n 40 ${unit}` : `systemctl ${action} ${['enable', 'disable'].includes(action) ? '--now ' : ''}${unit} && systemctl is-active ${unit}`;
    const j = await ag.execJob(req.params.id, { kind: 'shell', command: cmd, label: `Dienst ${action} ${unit}` }, 60e3);
    res.json({ output: j.output, code: j.code });
  }));
  app.post('/api/sys/agents/:id/jobs', h(async (req, res) => {
    const b = req.body || {};
    if (!['shell', 'update', 'reboot', 'shutdown', 'agent-update', 'facts'].includes(b.kind)) throw fail(400, 'Unbekannte Auftragsart');
    res.json(ag.createJob(req.params.id, { kind: b.kind, command: b.command, timeout: b.timeout, label: b.label }, req.user));
  }));
  app.post('/api/sys/jobs/bulk', h(async (req, res) => {
    const b = req.body || {};
    if (!['shell', 'update', 'facts', 'agent-update', 'reboot', 'shutdown'].includes(b.kind)) throw fail(400, 'Unbekannte Auftragsart');
    const ids = Array.isArray(b.ids) ? b.ids : [];
    res.json({ jobs: ids.map((id) => ag.createJob(id, { kind: b.kind, command: b.command, timeout: b.timeout }, req.user)) });
  }));
  app.get('/api/sys/jobs', h(async (req, res) => res.json({ jobs: ag.listJobs(req.query.agent ? String(req.query.agent) : null) })));
  app.get('/api/sys/jobs/:id', h(async (req, res) => { const j = ag.getJob(req.params.id); if (!j) throw fail(404, 'Unbekannt'); res.json(j); }));

  // Sets up SSH for an agent-managed machine: own key, installed by the agent, entered under "Maschinen".
  app.post('/api/sys/agents/:id/ssh', h(async (req, res) => {
    const a = ag.getAgent(req.params.id); if (!a) throw fail(404, 'Unbekannter Agent');
    if (!a.online) throw fail(409, 'Agent ist offline');
    if (a.facts?.machineId && a.facts.machineId === (fs.existsSync('/etc/machine-id') ? fs.readFileSync('/etc/machine-id', 'utf8').trim() : '')) return res.json({ ok: true, target: 'local' });
    const ips = new Set([a.ip, ...(a.facts?.net?.interfaces || []).flatMap((i) => i.addrs.map((x) => x.split('/')[0]))]);
    const known = api.loadHosts().find((x) => ips.has(x.host) || x.agentId === a.id);
    if (known) return res.json({ ok: true, alias: known.alias, target: `host:${known.alias}`, existed: true });
    const alias = String(a.hostname).replace(/[^\w.-]/g, '-').slice(0, 40) || `agent-${a.id}`;
    const key = api.keyFile(alias);
    await fsp.rm(key, { force: true }); await fsp.rm(`${key}.pub`, { force: true });
    const gen = await api.run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `claude-web-${alias}@${os.hostname()}`, '-f', key]);
    if (!gen.ok) throw fail(500, gen.out);
    await ag.runJob(a.id, { kind: 'authorize-key', key: fs.readFileSync(`${key}.pub`, 'utf8') }, 90e3);
    const hostsList = api.loadHosts().filter((x) => x.alias !== alias);
    hostsList.push({ alias, host: a.ip, user: 'root', port: 22, note: `per Agent eingerichtet (${a.facts?.os?.name || ''})`.trim(), added: Date.now(), agentId: a.id });
    api.saveHosts(hostsList);
    res.json({ ok: true, alias, target: `host:${alias}` });
  }));

  // Installs or updates the agent on a machine from "Maschinen" through its SSH key.
  app.post('/api/sys/hosts/:alias/install-agent', h(async (req, res) => {
    const hst = api.loadHosts().find((x) => x.alias === req.params.alias);
    if (!hst) throw fail(404, 'Unbekannte Maschine');
    const viaTs = /^100\./.test(hst.host) || !disc.getConfig().subnets.some((s) => disc.inCidr(hst.host, s.cidr));
    const ts = Object.values(os.networkInterfaces().tailscale0 || []).find((x) => x.family === 'IPv4')?.address;
    const server = viaTs && ts ? `https://${ts}:${ag.AGENT_PORT}` : ag.getSettings().agentUrl;
    const sudo = hst.user === 'root' ? '' : 'sudo -n ';
    const r = await term.execOn(`host:${hst.alias}`, `${sudo}bash -s -- ${ag.getSettings().enrollToken}`, ag.installScript(server));
    if (r.code !== 0) throw fail(400, /sudo/.test(r.out) && sudo ? `${hst.user} darf kein sudo ohne Passwort. Auf ${hst.alias}: echo '${hst.user} ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/${hst.user}` : r.out.slice(-1500));
    res.json({ ok: true, output: r.out.slice(-3000), server });
  }));

  // ---------- Discovery & network ----------
  app.get('/api/sys/discovery', h(async (req, res) => res.json({ config: disc.getConfig(), state: disc.getState(), devices: disc.listDevices(), suggest: disc.suggestSubnets() })));
  app.put('/api/sys/discovery', h(async (req, res) => res.json(disc.setConfig(req.body || {}))));
  app.post('/api/sys/discovery/scan', h(async (req, res) => res.json(await disc.scan(req.body || {}))));
  app.put('/api/sys/discovery/devices/:key', h(async (req, res) => res.json(disc.updateDevice(req.params.key, req.body || {}))));
  app.delete('/api/sys/discovery/devices/:key', h(async (req, res) => { disc.deleteDevice(req.params.key); res.json({ ok: true }); }));
  app.post('/api/sys/discovery/devices/:key/scan', h(async (req, res) => res.json(await disc.scanHost(req.params.key))));
  scans.onDone((s) => disc.ingestScanHosts(s.result?.hosts));
  app.get('/api/sys/scans', h(async (req, res) => res.json({ scans: scans.list(), profiles: scans.PROFILES, subnets: disc.getConfig().subnets })));
  app.post('/api/sys/scans', h(async (req, res) => res.json(scans.start(req.body || {}))));
  app.get('/api/sys/scans/:id', h(async (req, res) => res.json(scans.get(req.params.id))));
  app.post('/api/sys/scans/:id/cancel', h(async (req, res) => { scans.cancel(req.params.id); res.json({ ok: true }); }));
  app.delete('/api/sys/scans/:id', h(async (req, res) => { scans.remove(req.params.id); res.json({ ok: true }); }));
  app.get('/api/sys/net/live', h(async (req, res) => res.json(scans.live())));
  app.get('/api/sys/net/info', h(async (req, res) => res.json(await net.info())));
  app.post('/api/sys/net/tool', h(async (req, res) => res.json(await net.tool(req.body || {}))));
  app.get('/api/sys/net/plan', h(async (req, res) => {
    const p = net.ipPlan(String(req.query.cidr || ''), disc.listDevices(), ag.listAgents());
    if (!p) throw fail(400, 'Nur Netze von /22 bis /32');
    res.json(p);
  }));

  // ---------- Proxmox ----------
  app.get('/api/sys/pve/config', h(async (req, res) => res.json(px.getConfig())));
  app.put('/api/sys/pve/config', h(async (req, res) => {
    const c = px.setConfig(req.body || {});
    let test = null;
    if (c.hasSecret && c.url) test = await px.pve('GET', '/version').then((v) => ({ ok: true, version: v.version })).catch((e) => ({ ok: false, error: e.message }));
    res.json({ ...c, test });
  }));
  app.get('/api/sys/pve/overview', h(async (req, res) => res.json(await px.overview(req.query.force === '1'))));
  app.get('/api/sys/pve/nodes/:node', h(async (req, res) => res.json(await px.nodeInfo(req.params.node))));
  app.post('/api/sys/pve/vm/:node/:type/:vmid/:action', h(async (req, res) => res.json(await px.vmAction(req.params.node, req.params.type, Number(req.params.vmid), req.params.action))));
  app.delete('/api/sys/pve/vm/:node/:type/:vmid', h(async (req, res) => { await px.vmDelete(req.params.node, req.params.type, Number(req.params.vmid)); res.json({ ok: true }); }));
  app.get('/api/sys/pve/vm/:node/:type/:vmid', h(async (req, res) => res.json(await px.vmDetail(req.params.node, req.params.type, Number(req.params.vmid)))));
  app.post('/api/sys/pve/snapshot/:node/:type/:vmid', h(async (req, res) => { await px.snapshot(req.params.node, req.params.type, Number(req.params.vmid), req.body?.action, req.body?.name, req.body?.description); res.json({ ok: true }); }));
  app.post('/api/sys/pve/storage/:storage/enable-import', h(async (req, res) => res.json(await px.enableImport(req.params.storage))));
  app.get('/api/sys/pve/catalog', h(async (req, res) => {
    const pubs = ['id_ed25519.pub', 'id_rsa.pub'].map((f) => path.join(os.homedir(), '.ssh', f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8').trim());
    res.json({ images: px.IMAGES, presets: px.PRESETS, defaultKey: pubs[0] || '', defaults: px.getConfig().defaults });
  }));
  app.post('/api/sys/pve/create', h(async (req, res) => {
    const t = px.createVm(req.body || {});
    px.setConfig({ defaults: { node: req.body.node, storage: req.body.storage, importStorage: req.body.importStorage, bridge: req.body.bridge, user: req.body.user } });
    res.json(t);
  }));
  app.get('/api/sys/pve/tasks', h(async (req, res) => res.json({ tasks: px.listTasks() })));
  app.get('/api/sys/pve/tasks/:id', h(async (req, res) => { const t = px.getTask(req.params.id); if (!t) throw fail(404, 'Unbekannt'); res.json(t); }));

  // ---------- SSH / SFTP ----------
  app.get('/api/sys/ssh/targets', h(async (req, res) => res.json({ targets: term.targets() })));
  app.post('/api/sys/ssh/adhoc', h(async (req, res) => res.json(term.addAdhoc(req.body || {}))));
  app.post('/api/sys/ssh/forget-key', h(async (req, res) => { term.forgetHostKey(String(req.body?.host), Number(req.body?.port || 22)); res.json({ ok: true }); }));

  const T = (req) => String(req.query.target || req.body?.target || '');
  app.get('/api/sys/sftp/list', h(async (req, res) => res.json(await term.list(T(req), String(req.query.path || '')))));
  app.get('/api/sys/sftp/download', h(async (req, res) => term.download(T(req), String(req.query.path), res)));
  app.get('/api/sys/sftp/read', h(async (req, res) => res.json(await term.readText(T(req), String(req.query.path)))));
  app.post('/api/sys/sftp/write', h(async (req, res) => { await term.writeText(T(req), String(req.body.path), req.body.content); res.json({ ok: true }); }));
  app.post('/api/sys/sftp/mkdir', h(async (req, res) => { await term.mkdir(T(req), String(req.body.path)); res.json({ ok: true }); }));
  app.post('/api/sys/sftp/rename', h(async (req, res) => { await term.rename(T(req), String(req.body.from), String(req.body.to)); res.json({ ok: true }); }));
  app.post('/api/sys/sftp/chmod', h(async (req, res) => { await term.chmod(T(req), String(req.body.path), String(req.body.mode)); res.json({ ok: true }); }));
  app.post('/api/sys/sftp/delete', h(async (req, res) => { await term.remove(T(req), String(req.body.path)); res.json({ ok: true }); }));
  const up = multer({ dest: path.join(os.tmpdir(), 'cw-sftp'), limits: { fileSize: 2 * 1024 ** 3, files: 50 } });
  app.post('/api/sys/sftp/upload', up.array('files'), h(async (req, res) => { await term.upload(T(req), String(req.query.path), req.files || []); res.json({ ok: true }); }));
}

const twss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
twss.on('connection', (ws) => term.handleTerminal(ws));
export const termUpgrade = (req, socket, head) => twss.handleUpgrade(req, socket, head, (ws) => twss.emit('connection', ws, req));
