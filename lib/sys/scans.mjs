// On-demand network scans (nmap profiles) with history, progress and a diff against the previous run of the same target.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { load, save, rid, fail } from './common.mjs';

export const PROFILES = {
  ping: { name: 'Host-Erkennung', desc: 'Welche Geräte antworten (Ping/ARP), mit Hersteller und Namen', args: ['-sn', '-T4', '-PE', '-PS22,80,443,3389', '-PA80'] },
  quick: { name: 'Schnell-Portscan', desc: 'Die 100 häufigsten TCP-Ports', args: ['-sS', '-F', '-T4', '--open'] },
  services: { name: 'Dienste & Versionen', desc: 'Top-1000-Ports mit Dienst-/Versionserkennung', args: ['-sS', '-sV', '--version-light', '-T4', '--open'] },
  os: { name: 'Betriebssystem', desc: 'OS-Erkennung + Top-100-Ports', args: ['-sS', '-O', '--osscan-guess', '-F', '-T4', '--open'] },
  full: { name: 'Alle TCP-Ports', desc: 'Ports 1–65535 (dauert pro Host einige Minuten)', args: ['-sS', '-p-', '-T4', '--open', '--min-rate', '800'] },
  udp: { name: 'UDP', desc: 'Die 50 häufigsten UDP-Ports (DNS, DHCP, SNMP, NTP …)', args: ['-sU', '--top-ports', '50', '-T4', '--open', '--max-retries', '1'] },
  tls: { name: 'TLS/SSH-Prüfung', desc: 'Zertifikate, TLS-Versionen, Cipher und SSH-Algorithmen', args: ['-sS', '-sV', '-p', '22,443,465,636,853,993,995,3389,8006,8443,8743', '--script', 'ssl-cert,ssl-enum-ciphers,ssh2-enum-algos', '-T4', '--open'] },
  vuln: { name: 'Schwachstellen (sicher)', desc: 'NSE-Skripte der Kategorie „vuln and safe“ auf offenen Diensten', args: ['-sS', '-sV', '-F', '--script', 'vuln and safe', '-T4', '--open'] },
};
const TARGET = /^[a-zA-Z0-9.:/-]{1,64}$/;

let scans = load('scans.json', []);
const persist = () => { scans = scans.slice(-60); save('scans.json', scans); };
const running = new Map(); // id -> child
for (const s of scans) if (s.state === 'running') { s.state = 'failed'; s.error = 'Server wurde neu gestartet'; }

function parse(xml) {
  const hosts = [];
  for (const m of xml.matchAll(/<host[\s>][\s\S]*?<\/host>/g)) {
    const h = m[0];
    if (!/<status state="up"/.test(h)) continue;
    const ports = [...h.matchAll(/<port protocol="(\w+)" portid="(\d+)">([\s\S]*?)<\/port>/g)].map((p) => {
      const body = p[3];
      const st = (body.match(/<state state="([\w|]+)"/) || [])[1];
      const svc = body.match(/<service name="([^"]*)"([^>]*)>/) || body.match(/<service name="([^"]*)"([^>]*)\/>/);
      const attr = (k) => ((svc?.[2] || '').match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || '';
      const scripts = [...body.matchAll(/<script id="([^"]+)" output="([^"]*)"/g)].map((s) => ({ id: s[1], output: s[2].replace(/&#xa;/g, '\n').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() }));
      return { proto: p[1], port: Number(p[2]), state: st, service: svc?.[1] || '', product: [attr('product'), attr('version'), attr('extrainfo')].filter(Boolean).join(' '), scripts };
    }).filter((p) => p.state && p.state.startsWith('open'));
    hosts.push({
      ip: (h.match(/<address addr="([\d.]+)" addrtype="ipv4"/) || [])[1],
      mac: ((h.match(/<address addr="([0-9A-F:]{17})" addrtype="mac"/i) || [])[1] || '').toLowerCase(),
      vendor: ((h.match(/addrtype="mac" vendor="([^"]*)"/) || [])[1] || '').replace(/&amp;/g, '&'),
      hostname: (h.match(/<hostname name="([^"]+)"/) || [])[1] || '',
      os: [...h.matchAll(/<osmatch name="([^"]+)" accuracy="(\d+)"/g)].slice(0, 2).map((o) => `${o[1]} (${o[2]} %)`).join(' · '),
      latency: Number((h.match(/<times srtt="(\d+)"/) || [])[1] || 0) / 1000 || null,
      ports,
    });
  }
  const stats = xml.match(/<hosts up="(\d+)" down="(\d+)" total="(\d+)"/);
  return { hosts, up: stats ? Number(stats[1]) : hosts.length, total: stats ? Number(stats[3]) : null };
}

const RISKY = { 21: 'FTP (unverschlüsselt)', 23: 'Telnet (unverschlüsselt)', 69: 'TFTP', 110: 'POP3 (unverschlüsselt)', 135: 'MS-RPC', 139: 'NetBIOS', 445: 'SMB', 1433: 'MSSQL', 2375: 'Docker-API ohne TLS', 3306: 'MySQL', 3389: 'RDP', 5432: 'PostgreSQL', 5900: 'VNC', 6379: 'Redis', 9200: 'Elasticsearch', 11211: 'Memcached', 27017: 'MongoDB' };
export const riskOf = (port) => RISKY[port] || null;

function diff(prev, cur) {
  if (!prev) return null;
  const key = (h, p) => `${h.ip}:${p.proto}/${p.port}`;
  const before = new Set(prev.hosts.flatMap((h) => h.ports.map((p) => key(h, p))));
  const after = new Set(cur.hosts.flatMap((h) => h.ports.map((p) => key(h, p))));
  const hb = new Set(prev.hosts.map((h) => h.ip)); const ha = new Set(cur.hosts.map((h) => h.ip));
  return {
    newHosts: [...ha].filter((x) => !hb.has(x)), goneHosts: [...hb].filter((x) => !ha.has(x)),
    opened: [...after].filter((x) => !before.has(x)), closed: [...before].filter((x) => !after.has(x)),
  };
}

export function start({ target, profile }) {
  target = String(target || '').trim();
  const pr = PROFILES[profile];
  if (!pr) throw fail(400, 'Unbekanntes Scan-Profil');
  if (!TARGET.test(target) || target.startsWith('-')) throw fail(400, 'Ziel: IP, Hostname oder Netz wie 192.168.1.0/24');
  const bits = Number((target.match(/\/(\d+)$/) || [])[1] || 32);
  if (bits < 16) throw fail(400, 'Netz zu groß (mindestens /16)');
  if (profile !== 'ping' && bits < 22) throw fail(400, 'Port-Scans nur für Netze ab /22 – für größere Netze erst „Host-Erkennung“');
  if ([...running.keys()].length >= 2) throw fail(409, 'Es laufen schon zwei Scans');
  const s = { id: rid(), target, profile, name: pr.name, state: 'running', progress: 0, phase: 'Start', started: Date.now(), log: [] };
  scans.push(s); persist();
  const p = spawn('sudo', ['-n', 'nmap', ...pr.args, '-oX', '-', '--stats-every', '2s', target]);
  running.set(s.id, p);
  let out = ''; let err = '';
  p.stdout.on('data', (d) => {
    out += d;
    for (const m of String(d).matchAll(/<taskprogress task="([^"]+)"[^>]*percent="([\d.]+)"/g)) { s.progress = Math.round(Number(m[2])); s.phase = m[1]; }
    for (const m of String(d).matchAll(/<taskend task="([^"]+)"[^>]*extrainfo="([^"]*)"/g)) s.log.push(`${m[1]}: ${m[2]}`);
    for (const m of String(d).matchAll(/<host [\s\S]*?<address addr="([\d.]+)"/g)) s.log.push(`Host ${m[1]} antwortet`);
    s.log = s.log.slice(-200);
  });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => {
    running.delete(s.id);
    s.finished = Date.now();
    if (code !== 0 && !s.cancelled) { s.state = 'failed'; s.error = err.trim().slice(-800) || `nmap Exit ${code}`; persist(); return; }
    if (s.cancelled) { s.state = 'cancelled'; persist(); return; }
    const r = parse(out);
    const prev = [...scans].reverse().find((x) => x !== s && x.state === 'done' && x.target === target && x.profile === profile);
    Object.assign(s, { state: 'done', progress: 100, result: r, diff: diff(prev?.result, r),
      risks: r.hosts.flatMap((h) => h.ports.filter((x) => riskOf(x.port)).map((x) => ({ ip: h.ip, port: x.port, proto: x.proto, why: riskOf(x.port) }))) });
    persist();
    for (const fn of doneHooks) try { fn(s); } catch { /* ignore */ }
  });
  return s;
}
const doneHooks = [];
export const onDone = (fn) => doneHooks.push(fn);
export function cancel(id) {
  const p = running.get(id); const s = scans.find((x) => x.id === id);
  if (!p || !s) throw fail(404, 'Kein laufender Scan');
  s.cancelled = true; spawn('sudo', ['-n', 'kill', String(p.pid)]); p.kill();
}
export const list = () => [...scans].reverse().map(({ result, log, ...s }) => ({ ...s, hosts: result?.hosts?.length ?? null, ports: result?.hosts?.reduce((n, h) => n + h.ports.length, 0) ?? null }));
export const get = (id) => { const s = scans.find((x) => x.id === id); if (!s) throw fail(404, 'Unbekannter Scan'); return s; };
export function remove(id) { if (running.has(id)) throw fail(409, 'Scan läuft noch'); scans = scans.filter((x) => x.id !== id); persist(); }

// ---------- live counters for the "Infos" dashboard ----------
const rd = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
export function live() {
  const ifs = {};
  for (const l of rd('/proc/net/dev').split('\n').slice(2)) {
    const [n, rest] = l.split(':'); if (!rest) continue;
    const name = n.trim(); if (name === 'lo' || /^veth/.test(name)) continue;
    const v = rest.trim().split(/\s+/).map(Number);
    ifs[name] = { rx: v[0], rxPk: v[1], tx: v[8], txPk: v[9] };
  }
  const tcp = rd('/proc/net/tcp').split('\n').length + rd('/proc/net/tcp6').split('\n').length - 4;
  const est = (rd('/proc/net/tcp') + rd('/proc/net/tcp6')).split('\n').filter((l) => / 01 /.test(l.slice(30, 40))).length;
  const [l1, l5, l15] = rd('/proc/loadavg').split(' ').map(Number);
  return { t: Date.now(), ifs, conntrack: Number(rd('/proc/sys/net/netfilter/nf_conntrack_count')) || null, tcp, established: est, load: [l1, l5, l15], uptime: Number(rd('/proc/uptime').split(' ')[0]) };
}
