// Inventory: manual assets plus everything agents and Proxmox report, and the VM → hypervisor placement.
import { load, save, rid, fail, normMac } from './common.mjs';
import { listAgents } from './agents.mjs';
import { cachedOverview } from './proxmox.mjs';
import { listDevices } from './discovery.mjs';

export const ASSET_TYPES = ['server', 'vm', 'container', 'hypervisor', 'nas', 'switch', 'router', 'firewall', 'ap', 'ups', 'client', 'drucker', 'sonstiges'];
const FIELDS = ['name', 'type', 'ip', 'mac', 'location', 'manufacturer', 'model', 'serial', 'purchased', 'warranty', 'owner', 'notes', 'agentId', 'hostAlias', 'pveRef'];

let assets = load('assets.json', []);
export const listAssets = () => assets;
export function upsertAsset(b, id) {
  const a = id ? assets.find((x) => x.id === id) : { id: rid(), created: Date.now() };
  if (!a) throw fail(404, 'Unbekannter Eintrag');
  for (const f of FIELDS) if (b[f] !== undefined) a[f] = String(b[f] ?? '').slice(0, f === 'notes' ? 4000 : 200).trim();
  if (b.tags !== undefined) a.tags = (Array.isArray(b.tags) ? b.tags : String(b.tags).split(',')).map((t) => String(t).trim()).filter(Boolean).slice(0, 20);
  if (!a.name) throw fail(400, 'Name fehlt');
  if (!ASSET_TYPES.includes(a.type)) a.type = 'sonstiges';
  a.updated = Date.now();
  if (!id) assets.push(a);
  save('assets.json', assets);
  return a;
}
export function deleteAsset(id) {
  const n = assets.length; assets = assets.filter((a) => a.id !== id);
  if (assets.length === n) throw fail(404, 'Unbekannter Eintrag');
  save('assets.json', assets);
}

// All guests known from hypervisor agents and from the Proxmox API, with their MACs/UUIDs.
function guests() {
  const out = [];
  for (const a of listAgents()) {
    const hv = a.facts?.hypervisor;
    if (!hv?.guests) continue;
    for (const g of hv.guests) out.push({ ...g, hypervisor: a.hostname, hypervisorAgent: a.id, node: hv.node || a.hostname, source: 'agent' });
  }
  for (const v of cachedOverview()?.vms || []) {
    if (out.some((g) => g.node === v.node && String(g.vmid) === String(v.vmid))) continue;
    out.push({ type: v.type, vmid: String(v.vmid), name: v.name, status: v.status, macs: v.macs || [], uuid: v.uuid || '', node: v.node, hypervisor: v.node, source: 'proxmox' });
  }
  return out;
}

export function placementOf(agent, gs = guests()) {
  const macs = new Set((agent.facts?.net?.interfaces || []).map((i) => normMac(i.mac)).filter((m) => m && m !== '00:00:00:00:00:00'));
  const uuid = String(agent.facts?.dmi?.product_uuid || '').toLowerCase();
  const g = gs.find((x) => (uuid && x.uuid && x.uuid === uuid) || (x.macs || []).some((m) => macs.has(normMac(m))));
  return g ? { hypervisor: g.hypervisor, hypervisorAgent: g.hypervisorAgent, node: g.node, vmid: g.vmid, guestName: g.name, guestType: g.type, source: g.source } : null;
}

export function inventory() {
  const gs = guests();
  const agents = listAgents().map((a) => ({ ...a, placement: placementOf(a, gs) }));
  const byGuest = new Map(agents.filter((a) => a.placement).map((a) => [`${a.placement.node}/${a.placement.vmid}`, a.id]));
  const hypervisors = [];
  const nodes = new Map();
  for (const g of gs) {
    if (!nodes.has(g.node)) nodes.set(g.node, { node: g.node, agentId: g.hypervisorAgent || agents.find((a) => a.hostname === g.node)?.id || null, guests: [] });
    nodes.get(g.node).guests.push({ ...g, agentId: byGuest.get(`${g.node}/${g.vmid}`) || null });
  }
  for (const a of agents) if (a.facts?.hypervisor && !nodes.has(a.facts.hypervisor.node || a.hostname)) nodes.set(a.hostname, { node: a.hostname, agentId: a.id, guests: [] });
  hypervisors.push(...nodes.values());
  // Discovered network devices that are neither an agent nor already a manual entry.
  const devices = listDevices().filter((d) => !d.ignored).map((d) => ({ ...d, assetId: assets.find((a) => (a.mac && normMac(a.mac) === d.mac) || (a.ip && a.ip === d.ip))?.id || null }));
  return { assets, agents, hypervisors, devices };
}

export function csv() {
  const inv = inventory();
  const rows = [['Quelle', 'Name', 'Typ', 'IP', 'MAC', 'Betriebssystem', 'CPU', 'RAM (GB)', 'Hersteller', 'Modell', 'Seriennummer', 'Standort/Host', 'Notizen']];
  for (const a of inv.agents) {
    const f = a.facts || {};
    const ifs = f.net?.interfaces || [];
    rows.push(['Agent', a.hostname, f.hypervisor ? 'hypervisor' : f.virt && f.virt !== 'none' ? 'vm' : 'server',
      ifs.flatMap((i) => i.addrs).join(' '), ifs.map((i) => i.mac).join(' '), f.os?.name || '', f.cpu?.model || '',
      f.mem ? (f.mem.total / 2 ** 30).toFixed(1) : '', f.dmi?.sys_vendor || '', f.dmi?.product_name || '', f.dmi?.product_serial || '',
      a.placement ? `${a.placement.node} / VM ${a.placement.vmid}` : '', a.note || '']);
  }
  for (const d of inv.devices.filter((x) => !x.agentId && !x.assetId)) rows.push(['Netzwerk', d.label || d.hostname || d.ip, d.type || '', d.ip, d.mac || '', d.os || '', '', '', d.vendor || '', '', '', '', d.notes || '']);
  for (const a of inv.assets) rows.push(['Manuell', a.name, a.type, a.ip, a.mac, '', '', '', a.manufacturer, a.model, a.serial, a.location, a.notes]);
  return rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
}
