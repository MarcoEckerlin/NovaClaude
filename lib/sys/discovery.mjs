// Network discovery: nmap ping sweeps over the configured subnets plus the ARP/neighbour tables every agent reports.
// Devices are keyed by MAC (or IP when no MAC is visible) and remembered with first/last seen, vendor, names and ports.
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { load, save, fail, normMac } from './common.mjs';
import { listAgents } from './agents.mjs';

const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const ipNum = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
const numIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
export function cidrInfo(cidr) {
  const m = CIDR.exec(cidr); if (!m) return null;
  const bits = Number(m[5]); const mask = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0;
  const net = (ipNum(m.slice(1, 5).join('.')) & mask) >>> 0;
  return { cidr: `${numIp(net)}/${bits}`, net, bits, size: 2 ** (32 - bits), first: net + 1, last: net + 2 ** (32 - bits) - 2 };
}
export const inCidr = (ip, c) => { const i = cidrInfo(c); if (!i || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false; const n = ipNum(ip); return n >= i.net && n < i.net + i.size; };

function localSubnets() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(lo|tailscale|docker|br-|veth)/.test(name)) continue;
    for (const a of addrs) if (a.family === 'IPv4' && !a.internal) { const bits = a.cidr.split('/')[1]; out.push({ cidr: cidrInfo(`${a.address}/${bits}`).cidr, iface: name }); }
  }
  return out;
}

let cfg = load('discovery.json', null);
if (!cfg) { cfg = { subnets: localSubnets().map((s) => ({ cidr: s.cidr, name: s.iface, enabled: true })), intervalHours: 6, portScan: false }; save('discovery.json', cfg); }
let devices = load('devices.json', {});
const persist = (() => { let t; return () => { clearTimeout(t); t = setTimeout(() => save('devices.json', devices), 1000); }; })();
let state = { running: false, progress: 0, current: '', lastScan: cfg.lastScan || null, lastError: '' };

// OUI vendor lookup from nmap's own database (for MACs only seen in agent ARP tables).
let oui = null;
function vendorOf(mac) {
  if (!oui) {
    oui = new Map();
    try { for (const l of fs.readFileSync('/usr/share/nmap/nmap-mac-prefixes', 'utf8').split('\n')) if (l && l[0] !== '#') oui.set(l.slice(0, 6).toUpperCase(), l.slice(7).trim()); } catch { /* nmap missing */ }
  }
  const k = String(mac).replace(/:/g, '').slice(0, 6).toUpperCase();
  const v = oui.get(k);
  if (v) return v;
  return /^.[26ae]/i.test(mac) ? 'Lokal verwaltet (zufällige MAC)' : '';
}

const keyOf = (mac, ip) => (mac ? `mac:${normMac(mac)}` : `ip:${ip}`);
function upsert({ ip, mac, vendor, hostname, source, latency, up = true }) {
  if (!ip) return;
  mac = mac ? normMac(mac) : '';
  let k = keyOf(mac, ip);
  // An IP-only record becomes the MAC record once the MAC is known.
  if (mac && devices[`ip:${ip}`] && !devices[k]) { devices[k] = { ...devices[`ip:${ip}`], mac }; delete devices[`ip:${ip}`]; }
  if (!mac) { const byIp = Object.entries(devices).find(([, d]) => d.ip === ip && d.mac); if (byIp) k = byIp[0]; }
  const now = Date.now();
  const d = devices[k] || (devices[k] = { key: k, ip, mac, firstSeen: now, sources: [] });
  if (d.ip !== ip) { d.prevIps = [...new Set([d.ip, ...(d.prevIps || [])])].slice(0, 5); d.ip = ip; }
  if (mac) d.mac = mac;
  if (vendor) d.vendor = vendor; else if (mac && !d.vendor) d.vendor = vendorOf(mac);
  if (hostname) d.hostname = hostname;
  if (latency != null) d.latency = latency;
  if (up) d.lastSeen = now;
  if (source && !d.sources.includes(source)) d.sources.push(source);
  persist();
  return d;
}

// Agents report their neighbour table on every check-in, which keeps devices fresh between scans.
const VIRT_DEV = /^(lo|docker|br-|veth|virbr|cni|flannel|cali|tailscale|wg|tun|tap|fwbr|fwpr|fwln|vmbr\d+v)/;
export function ingestAgent(a) {
  for (const n of a.facts?.neighbors || []) if (!VIRT_DEV.test(n.dev || '') && ['REACHABLE', 'STALE', 'DELAY', 'PERMANENT'].includes(n.state)) upsert({ ip: n.ip, mac: n.mac, source: `arp:${a.hostname}`, up: n.state === 'REACHABLE' });
  for (const i of (a.facts?.net?.interfaces || []).filter((x) => !VIRT_DEV.test(x.name || ''))) for (const addr of i.addrs || []) {
    const ip = addr.split('/')[0];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && i.mac) upsert({ ip, mac: i.mac, hostname: a.hostname, source: 'agent' });
  }
}

function parseNmap(xml) {
  const hosts = [];
  for (const m of xml.matchAll(/<host[\s>][\s\S]*?<\/host>/g)) {
    const h = m[0];
    if (!/<status state="up"/.test(h)) continue;
    const ip = (h.match(/<address addr="([\d.]+)" addrtype="ipv4"/) || [])[1];
    const macM = h.match(/<address addr="([0-9A-F:]{17})" addrtype="mac"(?: vendor="([^"]*)")?/i);
    const hostname = (h.match(/<hostname name="([^"]+)"/) || [])[1];
    const rtt = (h.match(/<times srtt="(\d+)"/) || [])[1];
    const ports = [...h.matchAll(/<port protocol="(\w+)" portid="(\d+)"><state state="open"[^>]*\/>(?:<service name="([^"]*)"(?:[^>]*product="([^"]*)")?(?:[^>]*version="([^"]*)")?)?/g)]
      .map((p) => ({ proto: p[1], port: Number(p[2]), service: p[3] || '', product: [p[4], p[5]].filter(Boolean).join(' ') }));
    const osm = (h.match(/<osmatch name="([^"]+)" accuracy="(\d+)"/) || []);
    hosts.push({ ip, mac: macM?.[1], vendor: macM?.[2] ? macM[2].replace(/&amp;/g, '&') : '', hostname, latency: rtt ? Number(rtt) / 1000 : null, ports, os: osm[1] ? `${osm[1]} (${osm[2]} %)` : '' });
  }
  return hosts;
}

function nmap(args, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn('sudo', ['-n', 'nmap', ...args, '-oX', '-', '--stats-every', '3s']);
    let out = ''; let err = '';
    p.stdout.on('data', (d) => {
      out += d;
      const pr = [...String(d).matchAll(/<taskprogress task="([^"]+)"[^>]*percent="([\d.]+)"/g)].pop();
      if (pr) onProgress?.(Number(pr[2]), pr[1]);
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `nmap Exit ${code}`))));
  });
}

export async function scan({ cidrs, ports } = {}) {
  if (state.running) throw fail(409, 'Scan läuft bereits');
  const targets = (cidrs?.length ? cidrs : cfg.subnets.filter((s) => s.enabled).map((s) => s.cidr)).filter((c) => cidrInfo(c));
  if (!targets.length) throw fail(400, 'Kein Subnetz ausgewählt');
  state = { ...state, running: true, progress: 0, current: targets.join(', '), lastError: '', found: 0 };
  (async () => {
    try {
      for (const [i, t] of targets.entries()) {
        state.current = t;
        const xml = await nmap(['-sn', '-T4', '-PE', '-PS22,80,443,3389,8006', '-PA80', '--max-retries', '1', t], (pct) => { state.progress = Math.round(((i + pct / 100) / targets.length) * 100); });
        const up = parseNmap(xml);
        for (const hh of up) upsert({ ...hh, source: 'scan' });
        state.found += up.length;
        // Mark devices of this subnet that did not answer as offline (lastSeen stays).
        if ((ports ?? cfg.portScan) && cidrInfo(t).bits >= 22 && up.length) {
          state.current = `${t} · Ports`;
          const px = await nmap(['-sS', '-sV', '--version-light', '-F', '-T4', '--max-retries', '1', ...up.map((x) => x.ip)], (pct) => { state.progress = Math.round(((i + pct / 100) / targets.length) * 100); });
          for (const hh of parseNmap(px)) { const d = upsert({ ...hh, source: 'scan' }); if (d) { d.ports = hh.ports; d.portsAt = Date.now(); } }
        }
      }
      cfg.lastScan = Date.now(); save('discovery.json', cfg);
      state.lastScan = cfg.lastScan;
    } catch (e) { state.lastError = e.message; } finally { state.running = false; state.progress = 100; persist(); }
  })();
  return state;
}

export async function scanHost(key) {
  const d = devices[key]; if (!d) throw fail(404, 'Unbekanntes Gerät');
  const xml = await nmap(['-sS', '-sV', '-O', '--osscan-guess', '--top-ports', '1000', '-T4', d.ip]);
  const r = parseNmap(xml)[0];
  if (!r) { d.ports = []; d.portsAt = Date.now(); persist(); return d; }
  upsert({ ...r, source: 'scan' });
  Object.assign(d, { ports: r.ports, os: r.os || d.os, portsAt: Date.now() });
  persist();
  return d;
}

export const getConfig = () => cfg;
export function setConfig(b) {
  if (Array.isArray(b.subnets)) {
    cfg.subnets = b.subnets.map((s) => ({ cidr: cidrInfo(String(s.cidr).trim())?.cidr, name: String(s.name || '').slice(0, 40), enabled: s.enabled !== false })).filter((s) => s.cidr);
    for (const s of cfg.subnets) if (cidrInfo(s.cidr).bits < 16) throw fail(400, `${s.cidr} ist zu groß (mindestens /16)`);
  }
  if (b.intervalHours !== undefined) cfg.intervalHours = Math.max(0, Math.min(168, Number(b.intervalHours) || 0));
  if (b.portScan !== undefined) cfg.portScan = !!b.portScan;
  save('discovery.json', cfg);
  return cfg;
}
export const getState = () => state;
export const suggestSubnets = () => localSubnets();

export function listDevices() {
  const agents = listAgents();
  const scanned = Math.max(...cfg.subnets.map(() => cfg.lastScan || 0), 0);
  return Object.values(devices).map((d) => {
    const a = agents.find((x) => (x.facts?.net?.interfaces || []).some((i) => d.mac && normMac(i.mac) === d.mac) || (x.facts?.net?.interfaces || []).some((i) => i.addrs.some((ad) => ad.split('/')[0] === d.ip)));
    return { ...d, agentId: a?.id || null, agentName: a?.hostname || null, online: !!d.lastSeen && Date.now() - d.lastSeen < Math.max(30 * 60e3, scanned ? Date.now() - scanned + 60e3 : 0) };
  }).sort((x, y) => ipNum(x.ip) - ipNum(y.ip));
}
export function updateDevice(key, b) {
  const d = devices[key]; if (!d) throw fail(404, 'Unbekanntes Gerät');
  for (const f of ['label', 'type', 'notes']) if (b[f] !== undefined) d[f] = String(b[f]).slice(0, f === 'notes' ? 2000 : 80);
  if (b.ignored !== undefined) d.ignored = !!b.ignored;
  persist(); return d;
}
export function deleteDevice(key) { delete devices[key]; persist(); }

// Scheduled scans.
setInterval(() => {
  if (!cfg.intervalHours || state.running) return;
  if (Date.now() - (cfg.lastScan || 0) > cfg.intervalHours * 3600e3) scan().catch(() => {});
}, 5 * 60e3).unref();

// Results of manual scans (scans.mjs) also refresh the device list.
export function ingestScanHosts(hosts) {
  for (const hh of hosts || []) {
    const d = upsert({ ip: hh.ip, mac: hh.mac, vendor: hh.vendor, hostname: hh.hostname, latency: hh.latency, source: 'scan' });
    if (d && hh.ports?.length) { d.ports = hh.ports.map(({ proto, port, service, product }) => ({ proto, port, service, product })); d.portsAt = Date.now(); }
    if (d && hh.os) d.os = hh.os;
  }
  persist();
}
