// Proxmox VE API client, VM actions and the one-click Linux installer (cloud images + cloud-init).
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { load, save, rid, fail } from './common.mjs';
import { listAgents, runJob, installCommand } from './agents.mjs';

let cfg = load('proxmox.json', {});
export const getConfig = () => ({ url: cfg.url || '', tokenId: cfg.tokenId || '', hasSecret: !!cfg.secret, insecure: cfg.insecure !== false, defaults: cfg.defaults || {} });
export function setConfig(b) {
  const url = String(b.url ?? cfg.url ?? '').trim().replace(/\/+$/, '');
  if (url && !/^https:\/\/[a-zA-Z0-9.:[\]-]+$/.test(url)) throw fail(400, 'URL wie https://192.168.1.10:8006 angeben.');
  const tokenId = String(b.tokenId ?? cfg.tokenId ?? '').trim();
  if (tokenId && !/^[\w.-]+@[\w.-]+![\w.-]+$/.test(tokenId)) throw fail(400, 'Token-ID wie root@pam!claude angeben.');
  cfg = { ...cfg, url, tokenId, insecure: b.insecure !== undefined ? !!b.insecure : cfg.insecure !== false, defaults: { ...(cfg.defaults || {}), ...(b.defaults || {}) } };
  if (b.secret) cfg.secret = String(b.secret).trim();
  save('proxmox.json', cfg);
  return getConfig();
}

const agent = () => new https.Agent({ rejectUnauthorized: cfg.insecure === false, keepAlive: true });
let httpAgent = null;

export function pve(method, path, body) {
  if (!cfg.url || !cfg.tokenId || !cfg.secret) return Promise.reject(fail(400, 'Proxmox ist noch nicht eingerichtet (System → Einstellungen).'));
  httpAgent ||= agent();
  const u = new URL(`/api2/json${path}`, cfg.url);
  let data = null;
  const headers = { Authorization: `PVEAPIToken=${cfg.tokenId}=${cfg.secret}` };
  if (body && method !== 'GET') {
    data = new URLSearchParams(Object.entries(body).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)])).toString();
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers['Content-Length'] = Buffer.byteLength(data);
  } else if (body) for (const [k, v] of Object.entries(body)) u.searchParams.set(k, v);
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method, headers, agent: httpAgent, timeout: 30e3 }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let j = null; try { j = JSON.parse(buf); } catch { /* not json */ }
        if (res.statusCode >= 400) {
          const detail = j?.errors ? Object.entries(j.errors).map(([k, v]) => `${k}: ${v}`).join('; ') : '';
          return reject(fail(res.statusCode === 401 ? 502 : res.statusCode, `Proxmox: ${res.statusMessage}${detail ? ` (${detail})` : ''}`));
        }
        resolve(j?.data);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Proxmox antwortet nicht (Zeitüberschreitung)')));
    req.on('error', (e) => reject(fail(502, `Proxmox nicht erreichbar: ${e.message}`)));
    if (data) req.write(data);
    req.end();
  });
}

async function waitTask(node, upid, log, ms = 1800e3) {
  const t0 = Date.now(); let last = 0;
  while (Date.now() - t0 < ms) {
    const st = await pve('GET', `/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`);
    if (st.status === 'stopped') {
      if (st.exitstatus !== 'OK') throw new Error(`Proxmox-Task fehlgeschlagen: ${st.exitstatus}`);
      return;
    }
    if (log && Date.now() - last > 30e3) { log('… läuft noch'); last = Date.now(); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('Proxmox-Task dauert zu lange');
}

// ---------- Overview ----------
let cache = { at: 0, data: null };
export async function overview(force) {
  if (!force && cache.data && Date.now() - cache.at < 10e3) return cache.data;
  const [resources, nodes] = await Promise.all([pve('GET', '/cluster/resources'), pve('GET', '/nodes')]);
  const vms = resources.filter((r) => r.type === 'qemu' || r.type === 'lxc');
  // MAC addresses let the inventory place agent-reporting VMs on their hypervisor even without a node agent.
  await Promise.all(vms.map(async (v) => {
    try {
      const c = await pve('GET', `/nodes/${v.node}/${v.type}/${v.vmid}/config`);
      v.macs = Object.entries(c).filter(([k]) => /^net\d+$/.test(k)).map(([, s]) => (String(s).match(/([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/) || [])[1]?.toLowerCase()).filter(Boolean);
      v.uuid = (String(c.smbios1 || '').match(/uuid=([0-9a-fA-F-]{36})/) || [])[1]?.toLowerCase() || '';
      v.ostype = c.ostype; v.description = c.description || '';
    } catch { v.macs = []; }
  }));
  cache = { at: Date.now(), data: { nodes, vms, storage: resources.filter((r) => r.type === 'storage') } };
  return cache.data;
}
export const cachedOverview = () => cache.data;

export async function nodeInfo(node) {
  const [storage, networks] = await Promise.all([
    pve('GET', `/nodes/${node}/storage`, { enabled: 1 }),
    pve('GET', `/nodes/${node}/network`).catch(() => []),
  ]);
  return {
    storage: storage.map((s) => ({ storage: s.storage, content: s.content, type: s.type, avail: s.avail, total: s.total }))
      .sort((a, b) => ['lvmthin', 'zfspool', 'lvm', 'rbd', 'dir'].indexOf(a.type) - ['lvmthin', 'zfspool', 'lvm', 'rbd', 'dir'].indexOf(b.type) || a.storage.localeCompare(b.storage)),
    bridges: networks.filter((n) => n.type === 'bridge' || n.type === 'OVSBridge').map((n) => n.iface),
  };
}

const ACTIONS = { start: 'start', stop: 'stop', shutdown: 'shutdown', reboot: 'reboot', suspend: 'suspend', resume: 'resume' };
export async function vmAction(node, type, vmid, action) {
  if (!ACTIONS[action] || !['qemu', 'lxc'].includes(type)) throw fail(400, 'Unbekannte Aktion');
  const upid = await pve('POST', `/nodes/${node}/${type}/${vmid}/status/${ACTIONS[action]}`, {});
  cache.at = 0;
  return { upid };
}
export async function vmDelete(node, type, vmid) {
  const st = await pve('GET', `/nodes/${node}/${type}/${vmid}/status/current`);
  if (st.status === 'running') { await waitTask(node, await pve('POST', `/nodes/${node}/${type}/${vmid}/status/stop`, {})); }
  await waitTask(node, await pve('DELETE', `/nodes/${node}/${type}/${vmid}`, { purge: 1, 'destroy-unreferenced-disks': 1 }));
  cache.at = 0;
}

// ---------- One-click installer ----------
export const IMAGES = [
  { id: 'debian-13', name: 'Debian 13 (Trixie)', url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2', file: 'debian-13-genericcloud-amd64.qcow2', family: 'debian' },
  { id: 'debian-12', name: 'Debian 12 (Bookworm)', url: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2', file: 'debian-12-genericcloud-amd64.qcow2', family: 'debian' },
  { id: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img', file: 'ubuntu-24.04-server-cloudimg-amd64.qcow2', family: 'debian' },
  { id: 'ubuntu-2204', name: 'Ubuntu 22.04 LTS', url: 'https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img', file: 'ubuntu-22.04-server-cloudimg-amd64.qcow2', family: 'debian' },
  { id: 'rocky-9', name: 'Rocky Linux 9', url: 'https://dl.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud-Base.latest.x86_64.qcow2', file: 'rocky-9-genericcloud.qcow2', family: 'rhel' },
  { id: 'alma-9', name: 'AlmaLinux 9', url: 'https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2', file: 'almalinux-9-genericcloud.qcow2', family: 'rhel' },
];

export const PRESETS = [
  { id: 'small', name: 'Klein', cores: 1, memory: 1024, disk: 16 },
  { id: 'medium', name: 'Mittel', cores: 2, memory: 4096, disk: 32 },
  { id: 'large', name: 'Groß', cores: 4, memory: 8192, disk: 64 },
  { id: 'xl', name: 'Sehr groß', cores: 8, memory: 16384, disk: 128 },
];

const tasks = new Map(); // id -> { id, name, state, log[], vmid, node, started }
export const listTasks = () => [...tasks.values()].sort((a, b) => b.started - a.started).slice(0, 20);
export const getTask = (id) => tasks.get(id) || null;

function validSpec(b) {
  const s = {
    node: String(b.node || ''), image: IMAGES.find((i) => i.id === b.image), name: String(b.name || '').trim().toLowerCase(),
    cores: Number(b.cores), memory: Number(b.memory), disk: Number(b.disk), storage: String(b.storage || ''),
    importStorage: String(b.importStorage || ''), bridge: String(b.bridge || 'vmbr0'), vlan: b.vlan ? Number(b.vlan) : null,
    ip: String(b.ip || 'dhcp').trim(), gw: String(b.gw || '').trim(), dns: String(b.dns || '').trim(), user: String(b.user || 'admin').trim(),
    password: String(b.password || ''), sshKey: String(b.sshKey || '').trim(), installAgent: b.installAgent !== false,
    packages: String(b.packages || '').split(/[\s,]+/).filter((p) => /^[a-z0-9][a-z0-9+.-]*$/.test(p)).slice(0, 40),
    tags: String(b.tags || '').split(/[\s,;]+/).filter((t) => /^[\w-]+$/.test(t)).join(';'),
    onboot: !!b.onboot, vmid: b.vmid ? Number(b.vmid) : null,
  };
  if (!/^[\w.-]+$/.test(s.node)) throw fail(400, 'Node fehlt');
  if (!s.image) throw fail(400, 'Betriebssystem wählen');
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s.name)) throw fail(400, 'Name: nur Kleinbuchstaben, Ziffern und Bindestrich (gültiger Hostname).');
  if (!(s.cores >= 1 && s.cores <= 128) || !(s.memory >= 512 && s.memory <= 1048576) || !(s.disk >= 4 && s.disk <= 65536)) throw fail(400, 'CPU, RAM oder Disk außerhalb des erlaubten Bereichs');
  if (!/^[\w.-]+$/.test(s.storage) || !/^[\w.-]+$/.test(s.importStorage)) throw fail(400, 'Speicher wählen');
  if (!/^[\w.-]+$/.test(s.bridge)) throw fail(400, 'Bridge ungültig');
  if (s.ip !== 'dhcp' && !/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(s.ip)) throw fail(400, 'IP als dhcp oder z. B. 192.168.1.50/24 angeben');
  if (s.ip !== 'dhcp' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s.gw)) throw fail(400, 'Gateway fehlt');
  if (s.dns && !/^[\d. ,]+$/.test(s.dns)) throw fail(400, 'DNS ungültig');
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(s.user) || s.user === 'root') throw fail(400, 'Benutzername ungültig (nicht root)');
  if (!s.password && !s.sshKey) throw fail(400, 'Passwort oder SSH-Schlüssel angeben');
  if (s.vlan !== null && !(s.vlan >= 1 && s.vlan <= 4094)) throw fail(400, 'VLAN 1–4094');
  return s;
}

// Cloud-init user-data used when a node agent can drop it into a snippets storage (agent + guest agent preinstalled).
function userData(s, hash) {
  const lines = ['#cloud-config', `hostname: ${s.name}`, 'manage_etc_hosts: true', 'users:', `  - name: ${s.user}`,
    '    groups: [sudo]', '    shell: /bin/bash', '    sudo: "ALL=(ALL) NOPASSWD:ALL"', `    lock_passwd: ${s.password ? 'false' : 'true'}`];
  if (hash) lines.push(`    passwd: ${JSON.stringify(hash)}`);
  if (s.sshKey) lines.push('    ssh_authorized_keys:', ...s.sshKey.split('\n').filter(Boolean).map((k) => `      - ${JSON.stringify(k.trim())}`));
  lines.push(`ssh_pwauth: ${s.password ? 'true' : 'false'}`, 'package_update: true', 'packages:', '  - qemu-guest-agent', '  - curl', ...s.packages.map((p) => `  - ${p}`));
  lines.push('runcmd:', '  - [systemctl, enable, --now, qemu-guest-agent]');
  if (s.installAgent && s.image.family === 'debian') lines.push(`  - [bash, -c, ${JSON.stringify(installCommand().replace(/^curl/, 'curl --retry 10 --retry-all-errors').replace('| sudo bash', '| bash'))}]`);
  return `${lines.join('\n')}\n`;
}

const hypervisorAgent = (node) => listAgents().find((a) => a.online && a.facts?.hypervisor?.type === 'proxmox' && (a.facts.hypervisor.node === node || a.hostname === node));

export function createVm(body) {
  const s = validSpec(body);
  const task = { id: rid(), name: s.name, node: s.node, state: 'running', log: [], started: Date.now(), vmid: null };
  const log = (m) => { task.log.push(`${new Date().toLocaleTimeString('de-DE')}  ${m}`); };
  tasks.set(task.id, task);
  (async () => {
    // 1. image into the import storage (Proxmox ≥ 8.2: content type "import")
    const content = await pve('GET', `/nodes/${s.node}/storage/${s.importStorage}/content`, { content: 'import' }).catch(() => null);
    if (content === null) throw new Error(`Speicher ${s.importStorage} hat keinen Inhaltstyp „Import“. In Proxmox unter Rechenzentrum → Speicher → ${s.importStorage} → Inhalt „Import“ aktivieren (ab PVE 8.2).`);
    if (!content.some((c) => c.volid.endsWith(`import/${s.image.file}`))) {
      log(`Lade ${s.image.name} auf ${s.node}/${s.importStorage} …`);
      const upid = await pve('POST', `/nodes/${s.node}/storage/${s.importStorage}/download-url`, { content: 'import', filename: s.image.file, url: s.image.url });
      await waitTask(s.node, upid, log);
      log('Abbild geladen');
    } else log(`${s.image.name}-Abbild ist schon vorhanden`);

    const vmid = s.vmid || Number(await pve('GET', '/cluster/nextid'));
    task.vmid = vmid;

    // 2. optional custom cloud-init via the node agent (snippets)
    let cicustom; const hv = hypervisorAgent(s.node);
    if (hv) {
      try {
        const store = await pve('GET', `/nodes/${s.node}/storage`, { content: 'snippets', enabled: 1 });
        const snip = store.find((x) => x.storage === 'local') || store[0];
        if (snip) {
          const cfgSt = await pve('GET', `/storage/${snip.storage}`).catch(() => ({}));
          const base = cfgSt.path || '/var/lib/vz';
          const hash = s.password ? execFileSync('openssl', ['passwd', '-6', '-stdin'], { input: `${s.password}\n` }).toString().trim() : '';
          await runJob(hv.id, { kind: 'write-file', path: `${base}/snippets/claude-${vmid}-user.yaml`, content: userData(s, hash), mode: '640' }, 60e3);
          cicustom = `user=${snip.storage}:snippets/claude-${vmid}-user.yaml`;
          log(`Cloud-init mit Agent-Installation über Node-Agent ${hv.hostname} hinterlegt`);
        } else log('Kein Snippet-Speicher aktiv – Agent wird nicht automatisch installiert (Inhalt „Snippets“ auf local aktivieren).');
      } catch (e) { log(`Snippet nicht möglich: ${e.message}`); }
    } else if (s.installAgent) log('Kein Agent auf dem Proxmox-Node – Agent bitte nach dem Start mit dem Installationsbefehl einrichten.');

    // 3. create the VM
    log(`Lege VM ${vmid} (${s.name}) an …`);
    const net = `virtio,bridge=${s.bridge}${s.vlan ? `,tag=${s.vlan}` : ''},firewall=1`;
    const ipconfig0 = s.ip === 'dhcp' ? 'ip=dhcp' : `ip=${s.ip},gw=${s.gw}`;
    const upid = await pve('POST', `/nodes/${s.node}/qemu`, {
      vmid, name: s.name, cores: s.cores, memory: s.memory, cpu: 'host', ostype: 'l26', machine: 'q35', bios: 'seabios',
      scsihw: 'virtio-scsi-single', scsi0: `${s.storage}:0,import-from=${s.importStorage}:import/${s.image.file},discard=on,ssd=1,iothread=1`,
      ide2: `${s.storage}:cloudinit`, boot: 'order=scsi0', serial0: 'socket', vga: 'serial0', net0: net, agent: 'enabled=1',
      ipconfig0, nameserver: s.dns.replace(/,/g, ' ') || undefined, ciuser: s.user, cipassword: s.password || undefined,
      sshkeys: s.sshKey ? encodeURIComponent(`${s.sshKey.trim()}\n`) : undefined, cicustom, tags: s.tags || undefined,
      onboot: s.onboot ? 1 : 0, description: `Angelegt von NovaClaude am ${new Date().toLocaleString('de-DE')} (${s.image.name})`,
    });
    await waitTask(s.node, upid, log);
    log(`Disk auf ${s.disk} GB vergrößern …`);
    await waitTask(s.node, await pve('PUT', `/nodes/${s.node}/qemu/${vmid}/resize`, { disk: 'scsi0', size: `${s.disk}G` }), log);
    log('Starte VM …');
    await waitTask(s.node, await pve('POST', `/nodes/${s.node}/qemu/${vmid}/status/start`, {}), log);

    // 4. wait for the guest agent to report an address
    log('Warte auf IP-Adresse (QEMU-Gastagent) …');
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const ifs = await pve('GET', `/nodes/${s.node}/qemu/${vmid}/agent/network-get-interfaces`).catch(() => null);
      const ip = ifs?.result?.flatMap((x) => x['ip-addresses'] || []).find((a) => a['ip-address-type'] === 'ipv4' && !a['ip-address'].startsWith('127.'));
      if (ip) { task.ip = ip['ip-address']; log(`VM erreichbar unter ${task.ip}`); break; }
    }
    if (!task.ip) log(s.ip !== 'dhcp' ? `Feste IP: ${s.ip.split('/')[0]} (Gastagent meldet sich nicht)` : 'Keine IP gemeldet – das Abbild hat evtl. keinen QEMU-Gastagenten.');
    task.state = 'done'; log('Fertig ✓');
    cache.at = 0;
  })().catch((e) => { task.state = 'failed'; log(`Fehler: ${e.message}`); });
  return task;
}

// ---------- VM detail & snapshots ----------
const okType = (t) => { if (!['qemu', 'lxc'].includes(t)) throw fail(400, 'Ungültiger Typ'); return t; };
export async function vmDetail(node, type, vmid) {
  okType(type);
  const base = `/nodes/${node}/${type}/${vmid}`;
  const [config, status, snaps, ifs] = await Promise.all([
    pve('GET', `${base}/config`), pve('GET', `${base}/status/current`), pve('GET', `${base}/snapshot`).catch(() => []),
    type === 'qemu' ? pve('GET', `${base}/agent/network-get-interfaces`).catch(() => null) : pve('GET', `${base}/interfaces`).catch(() => null),
  ]);
  const ips = type === 'qemu'
    ? (ifs?.result || []).filter((i) => i.name !== 'lo').map((i) => ({ name: i.name, mac: i['hardware-address'], ips: (i['ip-addresses'] || []).map((a) => `${a['ip-address']}/${a.prefix}`) }))
    : (ifs || []).filter((i) => i.name !== 'lo').map((i) => ({ name: i.name, mac: i.hwaddr, ips: [i.inet, i.inet6].filter(Boolean) }));
  let osinfo = null;
  if (type === 'qemu' && status.agent) osinfo = await pve('GET', `${base}/agent/get-osinfo`).then((r) => r.result).catch(() => null);
  return { config, status, snapshots: snaps.filter((s) => s.name !== 'current').sort((a, b) => (b.snaptime || 0) - (a.snaptime || 0)), ifaces: ips, osinfo, webUrl: `${cfg.url}/#v1:0:=${type}%2F${vmid}` };
}
export async function snapshot(node, type, vmid, action, name, description) {
  okType(type);
  if (!/^[A-Za-z][\w-]{0,39}$/.test(String(name || ''))) throw fail(400, 'Snapshot-Name: Buchstabe am Anfang, dann Buchstaben, Ziffern, - oder _');
  const base = `/nodes/${node}/${type}/${vmid}/snapshot`;
  let upid;
  if (action === 'create') upid = await pve('POST', base, { snapname: name, description: String(description || '').slice(0, 200), ...(type === 'qemu' ? { vmstate: 0 } : {}) });
  else if (action === 'rollback') upid = await pve('POST', `${base}/${name}/rollback`, {});
  else if (action === 'delete') upid = await pve('DELETE', `${base}/${name}`);
  else throw fail(400, 'Ungültige Aktion');
  await waitTask(node, upid, null, 600e3);
  cache.at = 0;
}
// Adds the "import" (cloud images) and "snippets" (cloud-init) content types to a directory storage.
export async function enableImport(storage) {
  if (!/^[\w.-]+$/.test(storage)) throw fail(400, 'Speicher ungültig');
  const st = await pve('GET', `/storage/${storage}`);
  if (!['dir', 'nfs', 'cifs', 'cephfs'].includes(st.type)) throw fail(400, `${storage} ist kein Verzeichnis-Speicher (${st.type})`);
  const content = new Set(String(st.content || '').split(',').filter(Boolean));
  content.add('import'); content.add('snippets');
  await pve('PUT', `/storage/${storage}`, { content: [...content].join(',') });
  return { content: [...content].join(',') };
}
