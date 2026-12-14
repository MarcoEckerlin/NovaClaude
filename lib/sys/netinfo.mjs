// Network info for this server (interfaces, routes, DNS, Tailscale, firewall, sockets) and network tools (ping, trace, DNS, port, whois)
// that run here or on any agent.
import fs from 'node:fs';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { fail } from './common.mjs';
import { execJob } from './agents.mjs';
import { cidrInfo } from './discovery.mjs';

const run = (cmd, args, timeout = 15e3) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, maxBuffer: 8e6 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout), err: String(stderr || err?.message || '') }));
});
const json = async (cmd, args, fallback) => { const r = await run(cmd, args); try { return JSON.parse(r.out); } catch { return fallback; } };
const rd = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };

let pub = { at: 0, data: null };
function publicIp() {
  if (pub.data && Date.now() - pub.at < 15 * 60e3) return Promise.resolve(pub.data);
  return new Promise((resolve) => {
    const req = https.get('https://ipinfo.io/json', { timeout: 5000, headers: { accept: 'application/json', 'user-agent': 'curl/8' } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { try { const j = JSON.parse(b); pub = { at: Date.now(), data: { ip: j.ip, org: j.org, city: j.city, country: j.country, hostname: j.hostname } }; resolve(pub.data); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(null));
  });
}

async function pingOnce(host) {
  const r = await run('ping', ['-c', '3', '-i', '0.2', '-W', '1', '-q', host], 6e3);
  const loss = (r.out.match(/(\d+(?:\.\d+)?)% packet loss/) || [])[1];
  const avg = (r.out.match(/= [\d.]+\/([\d.]+)\//) || [])[1];
  return { host, ok: r.ok, loss: loss != null ? Number(loss) : 100, avg: avg ? Number(avg) : null };
}

export async function info() {
  const [addrs, routes, rules, neigh, tsRaw, sockets, nft, pubIp, dnsTest] = await Promise.all([
    json('ip', ['-j', '-s', 'addr'], []), json('ip', ['-j', 'route'], []), json('ip', ['-j', 'rule'], []), json('ip', ['-j', 'neigh'], []),
    json('tailscale', ['status', '--json'], null), run('sudo', ['-n', 'ss', '-H', '-tulpn']),
    run('sudo', ['-n', 'nft', 'list', 'table', 'inet', 'intranet']), publicIp(),
    run('getent', ['ahostsv4', 'debian.org'], 5e3),
  ]);
  const ifaces = addrs.filter((i) => i.ifname !== 'lo').map((i) => ({
    name: i.ifname, state: i.operstate, mac: i.address, mtu: i.mtu, kind: i.linkinfo?.info_kind || (i.ifname.startsWith('tailscale') ? 'tun' : 'ether'),
    speed: Number(rd(`/sys/class/net/${i.ifname}/speed`)) > 0 ? Number(rd(`/sys/class/net/${i.ifname}/speed`)) : null,
    addrs: (i.addr_info || []).filter((a) => a.scope === 'global').map((a) => ({ addr: `${a.local}/${a.prefixlen}`, family: a.family, dynamic: !!a.dynamic, valid: a.valid_life_time })),
    stats: i.stats64 ? { rx: i.stats64.rx.bytes, tx: i.stats64.tx.bytes, rxPk: i.stats64.rx.packets, txPk: i.stats64.tx.packets, rxErr: i.stats64.rx.errors, txErr: i.stats64.tx.errors, rxDrop: i.stats64.rx.dropped } : null,
  }));
  const gateways = [...new Set(routes.filter((r) => r.gateway).map((r) => r.gateway))];
  const dns = [...rd('/etc/resolv.conf').matchAll(/^nameserver\s+(\S+)/gm)].map((m) => m[1]);
  const search = (rd('/etc/resolv.conf').match(/^search\s+(.+)$/m) || [])[1] || '';
  const latency = await Promise.all([...gateways, ...dns.slice(0, 3), '1.1.1.1'].filter((v, i, a) => a.indexOf(v) === i).map(pingOnce));
  const ts = tsRaw ? {
    backend: tsRaw.BackendState, version: tsRaw.Version, tailnet: tsRaw.CurrentTailnet?.Name, magicDns: tsRaw.MagicDNSSuffix,
    self: { name: tsRaw.Self?.HostName, dns: tsRaw.Self?.DNSName, ips: tsRaw.Self?.TailscaleIPs, relay: tsRaw.Self?.Relay },
    peers: Object.values(tsRaw.Peer || {}).map((p) => ({ name: p.HostName, dns: p.DNSName, os: p.OS, ips: p.TailscaleIPs, online: p.Online, lastSeen: p.LastSeen, relay: p.Relay, direct: !!p.CurAddr, curAddr: p.CurAddr, rx: p.RxBytes, tx: p.TxBytes, exitNode: p.ExitNode, exitNodeOption: p.ExitNodeOption, routes: p.PrimaryRoutes || [] }))
      .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name)),
  } : null;
  const listen = sockets.out.split('\n').filter(Boolean).map((l) => {
    const p = l.trim().split(/\s+/); const [addr, port] = [p[4].slice(0, p[4].lastIndexOf(':')), p[4].slice(p[4].lastIndexOf(':') + 1)];
    return { proto: p[0], addr: addr.replace(/[[\]]/g, ''), port: Number(port), process: (l.match(/\("([^"]+)"/) || [])[1] || '' };
  }).filter((x, i, a) => a.findIndex((y) => y.proto === x.proto && y.port === x.port && y.addr === x.addr) === i).sort((a, b) => a.port - b.port);
  const fw = nft.ok ? nft.out.split('\n').map((l) => l.trim()).filter((l) => /^iifname /.test(l)).map((l) => ({
    iface: (l.match(/^iifname "(\S+)"/) || [])[1], packets: Number((l.match(/counter packets (\d+)/) || [])[1] ?? NaN) || 0, action: (l.match(/\b(accept|drop|reject)\b/) || [])[1],
    comment: (l.match(/comment "([^"]+)"/) || [])[1] || '', chain: '', match: l.replace(/^iifname "\S+"\s*/, '').replace(/counter packets \d+ bytes \d+/, '').replace(/\b(accept|drop|reject)\b.*$/, '').trim() || 'alles andere',
  })) : [];
  return {
    hostname: rd('/etc/hostname'), ifaces, routes: routes.map((r) => ({ dst: r.dst, gw: r.gateway, dev: r.dev, src: r.prefsrc, metric: r.metric, proto: r.protocol, scope: r.scope })),
    rules: rules.map((r) => ({ prio: r.priority, src: r.src, table: r.table, fwmark: r.fwmark, action: r.action })),
    neighbors: neigh.filter((n) => n.lladdr).map((n) => ({ ip: n.dst, mac: n.lladdr, dev: n.dev, state: (n.state || []).join(' ') })),
    dns, search, dnsOk: dnsTest.ok, latency, gateways, publicIp: pubIp, tailscale: ts, listen, firewall: fw,
  };
}

// ---------- tools ----------
const HOST = /^[a-zA-Z0-9.:-]{1,253}$/;
const TOOLS = {
  ping: (t) => `ping -c 4 -W 2 ${t}`,
  trace: (t) => `if command -v traceroute >/dev/null; then traceroute -n -w 2 -q 1 -m 20 ${t}; else tracepath -n ${t}; fi`,
  dns: (t) => `if command -v dig >/dev/null; then dig +noall +answer +stats ${t} A ${t} AAAA ${t} MX; else getent ahosts ${t}; fi`,
  rdns: (t) => `if command -v dig >/dev/null; then dig +short -x ${t}; else getent hosts ${t}; fi`,
  port: (t, port) => `timeout 4 bash -c '</dev/tcp/${t}/${port}' 2>&1 && echo "Port ${port} auf ${t}: offen" || echo "Port ${port} auf ${t}: geschlossen oder gefiltert"`,
  whois: (t) => `whois ${t} | grep -iE '^(netname|descr|country|org-?name|orgname|organisation|cidr|inetnum|route|origin|registrar|domain name|creation date|expir|name server)' | head -40`,
  mtu: (t) => `for s in 1472 1452 1400 1300 1200; do ping -c1 -W1 -M do -s $s ${t} >/dev/null 2>&1 && { echo "Größte Paketgröße ohne Fragmentierung: $s (MTU $((s+28)))"; exit 0; }; done; echo "Kein Test erfolgreich"`,
  http: (t) => `curl -sS -o /dev/null -k -m 8 -w 'HTTP %{http_code} · DNS %{time_namelookup}s · Verbindung %{time_connect}s · TLS %{time_appconnect}s · Gesamt %{time_total}s · %{remote_ip}\\n' '${/^https?:/.test(t) ? t : `https://${t}`}'`,
};
export const toolNames = Object.keys(TOOLS);
export async function tool({ tool: name, target, port, from }) {
  const fn = TOOLS[name]; if (!fn) throw fail(400, 'Unbekanntes Werkzeug');
  target = String(target || '').trim();
  if (name === 'http' ? !/^(https?:\/\/)?[a-zA-Z0-9.:-]+(\/[\w./?=&%-]*)?$/.test(target) : !HOST.test(target)) throw fail(400, 'Ziel ungültig');
  if (name === 'port' && !(Number(port) > 0 && Number(port) < 65536)) throw fail(400, 'Port ungültig');
  const cmd = fn(target, Number(port));
  if (!from || from === 'local') { const r = await run('bash', ['-c', cmd], 60e3); return { output: (r.out + (r.ok ? '' : r.err)).trim() || '(keine Ausgabe)' }; }
  const j = await execJob(from, { kind: 'shell', command: cmd, label: `net:${name}` }, 70e3);
  return { output: String(j.output || '').trim() || '(keine Ausgabe)' };
}

export function ipPlan(cidr, devices, agents) {
  const c = cidrInfo(cidr); if (!c || c.bits < 22) return null;
  const ipNum = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
  const cells = [];
  for (let n = c.net; n < c.net + c.size; n++) cells.push({ n, state: n === c.net || n === c.net + c.size - 1 ? 'reserved' : 'free' });
  for (const d of devices) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(d.ip)) continue;
    const i = ipNum(d.ip) - c.net; if (i < 0 || i >= c.size) continue;
    cells[i] = { n: c.net + i, state: d.agentId ? 'agent' : d.online ? 'online' : 'offline', ip: d.ip, name: d.label || d.agentName || d.hostname || d.vendor || '', key: d.key };
  }
  void agents;
  return { cidr: c.cidr, size: c.size, used: cells.filter((x) => ['agent', 'online', 'offline'].includes(x.state)).length, cells: cells.map((x) => ({ s: x.state, ip: x.ip, name: x.name, key: x.key })) };
}
