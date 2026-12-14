// NovaClaude – Systemverwaltung: Übersicht, Inventar, Agenten, Proxmox-VMs, SSH/SFTP-Terminal, Einstellungen.
/* global api, Terminal, FitAddon */
(() => {
  const root = document.getElementById('sysView');
  const H = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(9)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
    return e;
  };
  const clean = (k) => k.flat(9).filter((x) => x != null && x !== false);
  const put = (el, ...k) => el.replaceChildren(...clean(k));
  const ico = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#i-${name}`); s.append(u); s.setAttribute('fill', 'none'); return s; };
  const btn = (label, onclick, o = {}) => H('button', { class: 'ck-btn', type: o.type || 'button', 'data-variant': o.variant || 'flat', 'data-color': o.color || 'default', 'data-size': o.size || 'sm', 'data-icon-only': o.iconOnly || null, title: o.title, 'aria-label': o.title, disabled: o.disabled, onclick }, o.icon ? ico(o.icon) : null, o.iconOnly ? null : label);
  const chip = (text, color = 'default', variant = 'flat') => H('span', { class: 'ck-chip', 'data-color': color, 'data-variant': variant, 'data-size': 'sm' }, H('span', { class: 'ck-chip__content' }, text));
  const dot = (on) => H('span', { class: `sys-dot ${on ? 'on' : 'off'}`, title: on ? 'online' : 'offline' });
  const field = (label, input, hint) => H('label', { class: 'ck-field' }, H('span', { class: 'ck-label' }, label), input, hint ? H('span', { class: 'ck-hint' }, hint) : null);
  const input = (name, o = {}) => H('input', { name, type: o.type || 'text', value: o.value ?? '', placeholder: o.placeholder, autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', required: o.required, min: o.min, max: o.max, inputmode: o.inputmode });
  const select = (name, options, value) => H('select', { name }, options.map(([v, l]) => { const op = H('option', { value: v }, l); if (String(v) === String(value)) op.selected = true; return op; }));
  const sw = (name, label, checked) => { const i = H('input', { type: 'checkbox', class: 'ck-switch__input', name }); i.checked = !!checked; return H('label', { class: 'ck-switch', 'data-size': 'sm' }, i, H('span', { class: 'ck-switch__track' }, H('span', { class: 'ck-switch__thumb' })), H('span', { class: 'ck-switch__label' }, label)); };
  const card = (title, body, actions) => H('section', { class: 'ck-card sys-card', 'data-variant': 'bordered' }, title ? H('header', { class: 'sys-card-head' }, H('h3', null, title), actions ? H('div', { class: 'sys-actions' }, actions) : null) : null, H('div', { class: 'sys-card-body' }, body));
  const table = (head, rows, o = {}) => H('div', { class: 'ck-table-wrap sys-table' }, H('table', { class: 'ck-table', 'data-hoverable': o.hover ? '' : null, 'data-compact': '' },
    H('thead', null, H('tr', null, head.map((x) => H('th', null, x)))), H('tbody', null, rows.length ? rows : H('tr', null, H('td', { colspan: head.length, class: 'sys-muted' }, o.empty || 'Keine Einträge')))));
  const bar = (pct, label) => { const c = pct > 90 ? 'danger' : pct > 75 ? 'warning' : 'primary'; return H('div', { class: 'sys-bar', 'data-color': c, title: label || `${pct.toFixed(0)} %` }, H('i', { style: `width:${Math.min(100, Math.max(0, pct)).toFixed(1)}%` })); };
  const fmtB = (b) => { if (b == null || Number.isNaN(b)) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; let i = 0; let n = Number(b); while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`; };
  const fmtUp = (s) => { if (!s) return '–'; const d = Math.floor(s / 86400); const hh = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); return d ? `${d} T ${hh} Std` : hh ? `${hh} Std ${m} Min` : `${m} Min`; };
  const ago = (t) => { if (!t) return 'nie'; const s = (Date.now() - t) / 1000; if (s < 60) return 'gerade eben'; if (s < 3600) return `vor ${Math.floor(s / 60)} Min`; if (s < 86400) return `vor ${Math.floor(s / 3600)} Std`; return new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };
  const fmtTime = (t) => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

  function toast(text, color = 'default') {
    let region = document.querySelector('.sys-toasts');
    if (!region) { region = H('div', { class: 'sys-toasts', role: 'status' }); document.body.append(region); }
    const t = H('div', { class: 'sys-toast', 'data-color': color }, text);
    region.append(t); setTimeout(() => t.remove(), 4200);
  }
  const errToast = (e) => toast(e.message || String(e), 'danger');

  function modal(title, body, o = {}) {
    const d = H('dialog', { class: `sys-modal${o.wide ? ' wide' : ''}${o.full ? ' full' : ''}${o.big ? ' big' : ''}` });
    const close = () => { d.close(); d.remove(); o.onclose?.(); };
    d.append(H('header', { class: 'sys-modal-head' }, H('h3', null, title), btn('', close, { icon: 'x', iconOnly: true, variant: 'light', title: 'Schließen' })), H('div', { class: 'sys-modal-body' }, body));
    if (o.actions) d.append(H('footer', { class: 'sys-modal-foot' }, o.actions));
    d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    document.body.append(d); d.showModal();
    return { close, el: d };
  }
  function confirmBox(text, okLabel = 'OK', color = 'danger') {
    return new Promise((resolve) => {
      let done = false;
      const m = modal('Bestätigen', H('p', null, text), {
        actions: [btn('Abbrechen', () => m.close(), { variant: 'light' }), btn(okLabel, () => { done = true; m.close(); resolve(true); }, { variant: 'solid', color })],
        onclose: () => { if (!done) resolve(false); },
      });
    });
  }
  function promptBox(title, label, value = '') {
    return new Promise((resolve) => {
      const i = input('v', { value }); let done = false;
      const ok = () => { done = true; m.close(); resolve(i.value); };
      i.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
      const m = modal(title, field(label, i), { actions: [btn('Abbrechen', () => m.close(), { variant: 'light' }), btn('OK', ok, { variant: 'solid', color: 'primary' })], onclose: () => { if (!done) resolve(null); } });
      setTimeout(() => { i.focus(); i.select(); }, 30);
    });
  }
  async function copy(text) { try { await navigator.clipboard.writeText(text); toast('Kopiert', 'success'); } catch { toast('Kopieren nicht möglich', 'danger'); } }

  // ---------- Shell ----------
  const TABS = [['overview', 'Übersicht', 'home'], ['inventory', 'Inventar', 'note'], ['agents', 'Agenten', 'plug'], ['machines', 'Maschinen', 'server'], ['network', 'Netzwerk', 'globe'], ['vms', 'VMs', 'image'], ['terminal', 'Terminal', 'chev']];
  let tab = localStorage.getItem('cw.sysTab') || 'overview';
  let inv = null; let invAt = 0;
  const tabBar = H('div', { class: 'ck-tabs sys-tabs', 'data-variant': 'light', 'data-size': 'sm' }, H('div', { class: 'ck-tabs__list', role: 'tablist' }));
  const panes = {};
  for (const [id] of TABS) panes[id] = H('div', { class: `sys-pane sys-${id}`, hidden: true });
  root.append(H('div', { class: 'sys-wrap' }, tabBar, ...Object.values(panes)));
  for (const [id, label, icn] of TABS) {
    tabBar.firstChild.append(H('button', { class: 'ck-tabs__tab', role: 'tab', 'data-tab': id, onclick: () => setTab(id) }, ico(icn), H('span', null, label)));
  }
  function setTab(id) {
    tab = id; localStorage.setItem('cw.sysTab', id);
    for (const b of tabBar.querySelectorAll('[data-tab]')) { const on = b.dataset.tab === id; b.setAttribute('aria-selected', on); b.toggleAttribute('data-selected', on); }
    for (const [k, p] of Object.entries(panes)) p.hidden = k !== id;
    root.classList.toggle('term-mode', id === 'terminal');
    render();
  }
  async function loadInv(force) {
    if (!force && inv && Date.now() - invAt < 5000) return inv;
    inv = await api('GET', '/api/sys/inventory'); invAt = Date.now();
    return inv;
  }
  function render() {
    ({ overview: renderOverview, inventory: renderInventory, agents: renderAgents, network: renderNetwork, machines: renderMachines, vms: renderVms, terminal: renderTerminal, })[tab]?.().catch?.(errToast);
  }
  let refreshTimer = null;
  function show() {
    setTab(tab);
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => { if (!root.hidden && ['overview', 'agents'].includes(tab) && !document.querySelector('.sys-modal')) render(); }, 20e3);
  }

  const agentKind = (a) => (a.facts?.hypervisor ? 'hypervisor' : a.facts?.virt && !['none', ''].includes(a.facts.virt) ? (/lxc|docker|podman|openvz|systemd-nspawn/.test(a.facts.virt) ? 'container' : 'vm') : 'server');
  const ipsOf = (a) => (a.facts?.net?.interfaces || []).flatMap((i) => i.addrs.map((x) => x.split('/')[0])).filter((x) => !x.includes(':'));
  const where = (a) => (a.placement ? `${a.placement.node} · ${a.placement.guestType === 'lxc' ? 'CT' : 'VM'} ${a.placement.vmid}` : '');

  // ---------- Übersicht ----------
  async function renderOverview() {
    const d = await loadInv(true);
    const p = panes.overview;
    const ag = d.agents;
    const online = ag.filter((a) => a.online).length;
    const upd = ag.reduce((s, a) => s + (a.facts?.updates || 0), 0);
    const reboot = ag.filter((a) => a.facts?.rebootRequired);
    const failed = ag.filter((a) => a.facts?.failedUnits?.length);
    const full = ag.flatMap((a) => (a.facts?.disks || []).filter((x) => x.size && (1 - x.free / x.size) > 0.9).map((x) => ({ a, x })));
    const guests = d.hypervisors.flatMap((x) => x.guests);
    const stat = (label, value, color, sub) => H('div', { class: 'ck-stat sys-stat', 'data-variant': 'card', 'data-bordered': '', 'data-color': color, 'data-size': 'sm' }, H('span', { class: 'ck-stat__label' }, label), H('span', { class: 'ck-stat__value' }, String(value)), sub ? H('span', { class: 'sys-muted small' }, sub) : null);
    const issues = [];
    for (const a of ag.filter((x) => !x.online)) issues.push([chip('offline', 'danger'), a.hostname, `zuletzt ${ago(a.lastSeen)}`, a]);
    for (const a of failed) issues.push([chip('Dienste', 'danger'), a.hostname, a.facts.failedUnits.join(', '), a]);
    for (const { a, x } of full) issues.push([chip('Speicher', 'warning'), a.hostname, `${x.mount} zu ${Math.round((1 - x.free / x.size) * 100)} % voll`, a]);
    for (const a of reboot) issues.push([chip('Neustart', 'warning'), a.hostname, 'Neustart nach Updates nötig', a]);
    const firstEver = Math.min(...(d.devices || []).map((x) => x.firstSeen), Date.now());
    for (const dv of (d.devices || []).filter((x) => !x.agentId && !x.assetId && Date.now() - x.firstSeen < 86400e3 && x.firstSeen - firstEver > 3600e3)) issues.push([chip('Neu im Netz', 'primary'), dv.ip, [dv.vendor, dv.mac].filter(Boolean).join(' · '), { device: dv }]);
    for (const a of ag.filter((x) => x.facts?.securityUpdates)) issues.push([chip('Sicherheit', 'warning'), a.hostname, `${a.facts.securityUpdates} Sicherheitsupdates`, a]);

    put(p, 
      H('div', { class: 'sys-stats' },
        stat('Agenten online', `${online}/${ag.length}`, online === ag.length ? 'success' : 'warning'),
        stat('Updates offen', upd, upd ? 'warning' : 'success', `${ag.filter((a) => a.facts?.updates).length} Systeme`),
        stat('Neustart nötig', reboot.length, reboot.length ? 'warning' : 'success'),
        stat('Gäste', `${guests.filter((g) => g.status === 'running').length}/${guests.length}`, 'primary', 'laufend / gesamt'),
        stat('Netzwerkgeräte', (d.devices || []).filter((x) => x.online).length, 'default', `${(d.devices || []).filter((x) => !x.agentId && !x.assetId).length} ohne Inventar`)),
      card('Hinweise', issues.length ? H('ul', { class: 'sys-list' }, issues.slice(0, 30).map(([c, n, t, a]) => H('li', { onclick: () => (a.device ? openDevice(a.device) : openAgent(a.id)) }, c, H('b', null, n), H('span', { class: 'sys-muted' }, t)))) : H('p', { class: 'sys-muted' }, ag.length ? 'Alles in Ordnung.' : 'Noch keine Agenten. Unter „Agenten“ findest du den Installationsbefehl.'),
      upd ? [btn('Alle aktualisieren', () => bulkUpdate(ag.filter((a) => a.online && a.facts?.updates)), { color: 'primary', icon: 'bolt' })] : null),
      card('Topologie', topology(d)),
    );
  }
  function topology(d) {
    const hv = d.hypervisors;
    const loose = d.agents.filter((a) => !a.placement && !a.facts?.hypervisor);
    const agentById = Object.fromEntries(d.agents.map((a) => [a.id, a]));
    if (!hv.length && !loose.length) return H('p', { class: 'sys-muted' }, 'Sobald Agenten oder Proxmox verbunden sind, siehst du hier, welche VM auf welchem Hypervisor läuft.');
    return H('div', { class: 'sys-topo' },
      hv.map((n) => {
        const a = agentById[n.agentId];
        return H('div', { class: 'sys-topo-node' },
          H('div', { class: 'sys-topo-head', onclick: a ? () => openAgent(a.id) : null }, ico('server'), H('b', null, n.node), a ? dot(a.online) : chip('kein Agent', 'default'), H('span', { class: 'sys-muted small' }, `${n.guests.length} Gäste`)),
          H('ul', null, n.guests.sort((x, y) => Number(x.vmid) - Number(y.vmid)).map((g) => {
            const ga = agentById[g.agentId];
            return H('li', { class: ga ? 'link' : '', onclick: ga ? () => openAgent(ga.id) : null },
              H('span', { class: `sys-dot ${g.status === 'running' ? 'on' : 'off'}` }), H('code', null, g.vmid), H('span', { class: 'grow' }, g.name || '–'),
              H('span', { class: 'sys-muted small' }, g.type === 'lxc' ? 'CT' : 'VM'), ga ? chip('Agent', ga.online ? 'success' : 'danger') : null);
          })));
      }),
      loose.length ? H('div', { class: 'sys-topo-node' }, H('div', { class: 'sys-topo-head' }, ico('plug'), H('b', null, 'Ohne Hypervisor-Zuordnung')),
        H('ul', null, loose.map((a) => H('li', { class: 'link', onclick: () => openAgent(a.id) }, dot(a.online), H('span', { class: 'grow' }, a.hostname), H('span', { class: 'sys-muted small' }, agentKind(a)))))) : null);
  }
  async function bulkUpdate(list) {
    if (!list.length) return;
    if (!await confirmBox(`Updates auf ${list.length} System(en) installieren?\n${list.map((a) => a.hostname).join(', ')}`, 'Installieren', 'primary')) return;
    await api('POST', '/api/sys/jobs/bulk', { kind: 'update', ids: list.map((a) => a.id) }).then(() => toast('Updates gestartet', 'success'), errToast);
  }

  // ---------- Inventar ----------
  let invFilter = { q: '', type: '' };
  async function renderInventory() {
    const d = await loadInv(true);
    const p = panes.inventory;
    const rows = [
      ...d.agents.map((a) => ({ src: 'Agent', name: a.hostname, type: agentKind(a), ip: ipsOf(a).join(', '), os: a.facts?.os?.name || '', where: where(a), online: a.online, open: () => openAgent(a.id) })),
      ...d.hypervisors.flatMap((n) => n.guests.filter((g) => !g.agentId).map((g) => ({ src: g.source === 'proxmox' ? 'Proxmox' : 'Hypervisor', name: g.name || `${g.type} ${g.vmid}`, type: g.type === 'lxc' ? 'container' : 'vm', ip: '', os: '', where: `${n.node} · ${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid}`, online: g.status === 'running', open: null }))),
      ...(d.devices || []).filter((dv) => !dv.agentId && !dv.assetId).map((dv) => ({ src: 'Netzwerk', name: dv.label || dv.hostname || dv.ip, type: dv.type || 'entdeckt', ip: dv.ip, os: dv.vendor || '', where: dv.mac || '', online: dv.online, open: () => openDevice(dv) })),
      ...d.assets.map((a) => ({ src: 'Manuell', name: a.name, type: a.type, ip: a.ip || '', os: [a.manufacturer, a.model].filter(Boolean).join(' '), where: a.location || '', online: null, open: () => editAsset(a, d.types) })),
    ];
    const q = invFilter.q.toLowerCase();
    const shown = rows.filter((r) => (!invFilter.type || r.type === invFilter.type) && (!q || `${r.name} ${r.ip} ${r.os} ${r.where} ${r.src}`.toLowerCase().includes(q))).sort((a, b) => a.name.localeCompare(b.name));
    const search = input('q', { value: invFilter.q, placeholder: 'Suchen (Name, IP, OS, Ort)…' });
    search.addEventListener('input', () => { invFilter.q = search.value; renderInventoryDebounced(); });
    const types = [...new Set(rows.map((r) => r.type))].sort();
    const ts = select('type', [['', 'Alle Typen'], ...types.map((t) => [t, t])], invFilter.type);
    ts.addEventListener('change', () => { invFilter.type = ts.value; renderInventory(); });
    put(p, 
      H('div', { class: 'sys-toolbar' }, H('div', { class: 'sys-search' }, search), ts,
        btn('Eintrag', () => editAsset(null, d.types), { icon: 'plus', color: 'primary' }),
        H('a', { class: 'ck-btn', 'data-variant': 'flat', 'data-size': 'sm', href: '/api/sys/inventory.csv', download: '' }, ico('save'), 'CSV')),
      table(['Name', 'Typ', 'IP', 'System / Modell', 'Ort / Host', 'Quelle'], shown.map((r) => H('tr', { class: r.open ? 'link' : '', onclick: r.open },
        H('td', null, H('span', { class: 'sys-name' }, r.online === null ? null : dot(r.online), r.name)), H('td', null, chip(r.type)), H('td', { class: 'mono' }, r.ip || '–'),
        H('td', null, r.os || '–'), H('td', null, r.where || '–'), H('td', { class: 'sys-muted' }, r.src))), { hover: true, empty: 'Nichts gefunden' }),
      H('p', { class: 'sys-muted small' }, `${shown.length} von ${rows.length} Einträgen. Agenten, Proxmox-Gäste und per Netzwerk-Scan entdeckte Geräte erscheinen automatisch; entdeckte Geräte übernimmst du per Klick ins Inventar.`));
    if (document.activeElement?.name !== 'q' && invFilter.q) { /* keep */ }
    if (renderInventory.focus) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); renderInventory.focus = false; }
  }
  let invT = null;
  function renderInventoryDebounced() { clearTimeout(invT); invT = setTimeout(() => { renderInventory.focus = true; renderInventory(); }, 250); }

  function editAsset(a0, types) {
    const f = H('form', { class: 'sys-form' });
    const v = a0 || { type: 'server' };
    const a = a0 && !a0._new ? a0 : null;
    f.append(H('div', { class: 'sys-grid' },
      field('Name', input('name', { value: v.name, required: true })), field('Typ', select('type', types.map((t) => [t, t]), v.type)),
      field('IP', input('ip', { value: v.ip })), field('MAC', input('mac', { value: v.mac })),
      field('Hersteller', input('manufacturer', { value: v.manufacturer })), field('Modell', input('model', { value: v.model })),
      field('Seriennummer', input('serial', { value: v.serial })), field('Standort / Rack', input('location', { value: v.location })),
      field('Gekauft am', input('purchased', { value: v.purchased, type: 'date' })), field('Garantie bis', input('warranty', { value: v.warranty, type: 'date' })),
      field('Verantwortlich', input('owner', { value: v.owner })), field('Tags (Komma)', input('tags', { value: (v.tags || []).join(', ') }))),
    field('Notizen', H('textarea', { name: 'notes', rows: 3 }, v.notes || '')));
    const save = async () => {
      const body = Object.fromEntries(new FormData(f));
      try { await api(a ? 'PUT' : 'POST', a ? `/api/sys/assets/${a.id}` : '/api/sys/assets', body); m.close(); toast('Gespeichert', 'success'); invAt = 0; render(); } catch (e) { errToast(e); }
    };
    f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    const m = modal(a ? a.name : 'Neuer Inventareintrag', f, {
      wide: true,
      actions: [a ? btn('Löschen', async () => { if (await confirmBox(`„${a.name}“ löschen?`, 'Löschen')) { await api('DELETE', `/api/sys/assets/${a.id}`).catch(errToast); m.close(); renderInventory(); } }, { color: 'danger', variant: 'light' }) : null,
        H('span', { class: 'grow' }), btn('Abbrechen', () => m.close(), { variant: 'light' }), btn('Speichern', save, { variant: 'solid', color: 'primary' })],
    });
  }

  // ---------- Agenten ----------
  const agentSel = new Set();
  const isOld = (a, v) => a.facts?.agentVersion && v && a.facts.agentVersion !== v;
  async function renderAgents() {
    const [d, setup, { hosts: hostList }] = await Promise.all([loadInv(true), api('GET', '/api/sys/agents/setup'), api('GET', '/api/hosts')]);
    const p = panes.agents;
    const list = d.agents.sort((a, b) => a.hostname.localeCompare(b.hostname));
    for (const id of [...agentSel]) if (!list.some((a) => a.id === id)) agentSel.delete(id);
    const ipsAll = new Set(list.flatMap((a) => [a.ip, ...ipsOf(a)]));
    const without = hostList.filter((hst) => !ipsAll.has(hst.host) && !hst.agentId);
    const sel = () => list.filter((a) => agentSel.has(a.id));
    const bulk = async (kind, label, color = 'primary') => {
      const l = sel().filter((a) => a.online);
      if (!l.length) return toast('Keine Online-Agenten ausgewählt', 'danger');
      if (!await confirmBox(`${label} auf ${l.length} System(en)?\n${l.map((a) => a.hostname).join(', ')}`, label, color)) return;
      api('POST', '/api/sys/jobs/bulk', { kind, ids: l.map((a) => a.id), timeout: kind === 'update' ? 3600 : undefined }).then(() => { toast('Aufträge gesendet', 'success'); setTimeout(renderAgents, 3000); }, errToast);
    };
    const all = H('input', { type: 'checkbox', title: 'Alle auswählen', onchange: (e) => { for (const a of list) if (e.target.checked) agentSel.add(a.id); else agentSel.delete(a.id); renderAgents(); } });
    all.checked = list.length > 0 && list.every((a) => agentSel.has(a.id));
    const old = list.filter((a) => isOld(a, setup.version));
    put(p,
      H('div', { class: 'sys-toolbar' }, H('h3', { class: 'grow' }, `Agenten`, H('span', { class: 'sys-muted' }, ` ${list.filter((a) => a.online).length}/${list.length} online`)),
        old.length ? btn(`${old.length} veraltet – aktualisieren`, () => { agentSel.clear(); for (const a of old) agentSel.add(a.id); bulk('agent-update', 'Agent aktualisieren'); }, { icon: 'bolt', color: 'warning' }) : null,
        btn('Installieren', () => installHelp(setup), { icon: 'plus', variant: 'solid', color: 'primary' })),
      agentSel.size ? H('div', { class: 'sys-bulk' }, H('b', null, `${agentSel.size} ausgewählt`),
        btn('System-Updates', () => bulk('update', 'Updates installieren'), { icon: 'bolt' }), btn('Agent aktualisieren', () => bulk('agent-update', 'Agent aktualisieren'), { icon: 'upload' }),
        btn('Daten neu melden', () => bulk('facts', 'Daten neu melden'), { icon: 'eye' }), btn('Neustart', () => bulk('reboot', 'Neu starten', 'warning'), { icon: 'logout', color: 'warning' }),
        btn('Herunterfahren', () => bulk('shutdown', 'Herunterfahren', 'danger'), { icon: 'stop', color: 'danger' }), btn('Auswahl aufheben', () => { agentSel.clear(); renderAgents(); }, { variant: 'light' })) : null,
      H('div', { class: 'ck-table-wrap sys-table' }, H('table', { class: 'ck-table', 'data-hoverable': '', 'data-compact': '' },
        H('thead', null, H('tr', null, H('th', { class: 'sys-chk' }, all), ['Host', 'System', 'CPU', 'RAM', 'Disk', 'Updates', 'Agent', 'Ort', 'Gemeldet'].map((x) => H('th', null, x)))),
        H('tbody', null, list.length ? list.map((a) => {
          const f = a.facts || {};
          const memPct = f.mem ? (1 - f.mem.available / f.mem.total) * 100 : 0;
          const rootDisk = (f.disks || []).find((x) => x.mount === '/') || (f.disks || [])[0];
          const cb = H('input', { type: 'checkbox', onclick: (e) => e.stopPropagation(), onchange: (e) => { if (e.target.checked) agentSel.add(a.id); else agentSel.delete(a.id); renderAgents(); } });
          cb.checked = agentSel.has(a.id);
          return H('tr', { class: 'link', onclick: () => openAgent(a.id) },
            H('td', { class: 'sys-chk' }, cb),
            H('td', null, H('span', { class: 'sys-name' }, dot(a.online), H('b', null, a.hostname)), H('div', { class: 'sys-muted small mono' }, ipsOf(a)[0] || a.ip || '')),
            H('td', null, f.os?.name || '–', H('div', { class: 'sys-muted small' }, `${agentKind(a)}${f.uptime ? ` · ${fmtUp(f.uptime)}` : ''}`)),
            H('td', null, f.cpuPct != null ? [bar(f.cpuPct), H('span', { class: 'sys-muted small' }, `${f.cpuPct.toFixed(0)} % · ${f.cpu.threads} T`)] : H('span', { class: 'mono' }, f.cpu ? f.cpu.load[0].toFixed(2) : '–')),
            H('td', null, f.mem ? [bar(memPct), H('span', { class: 'sys-muted small' }, fmtB(f.mem.total))] : '–'),
            H('td', null, rootDisk ? [bar((1 - rootDisk.free / rootDisk.size) * 100), H('span', { class: 'sys-muted small' }, fmtB(rootDisk.size))] : '–'),
            H('td', null, f.updates ? chip(String(f.updates), f.securityUpdates ? 'danger' : 'warning') : f.updates === 0 ? chip('aktuell', 'success') : '–', f.rebootRequired ? chip('Neustart', 'warning') : null),
            H('td', null, f.agentVersion ? chip(`v${f.agentVersion}`, isOld(a, setup.version) ? 'warning' : 'default') : '–'),
            H('td', { class: 'small' }, where(a) || '–'), H('td', { class: 'sys-muted small' }, ago(a.lastSeen)));
        }) : H('tr', null, H('td', { colspan: 10, class: 'sys-muted' }, 'Noch kein Agent registriert'))))),
      without.length ? card('Maschinen ohne Agent', [H('p', { class: 'sys-muted' }, 'Diese Rechner sind unter „Maschinen“ per SSH verbunden. Der Agent lässt sich direkt über die SSH-Verbindung installieren (root oder sudo ohne Passwort nötig).'),
        H('ul', { class: 'sys-list' }, without.map((hst) => H('li', { class: 'static' }, ico('server'), H('b', null, hst.alias), H('span', { class: 'sys-muted grow' }, `${hst.user}@${hst.host}`),
          btn('Terminal', () => openTerminal(`host:${hst.alias}`, hst.alias), { icon: 'chev', variant: 'light' }),
          btn('Agent installieren', (e) => installViaSsh(hst.alias, e.currentTarget), { icon: 'plug', color: 'primary' }))))]) : null);
  }
  function installHelp(setup) {
    modal('Agent installieren', H('div', { class: 'sys-form' },
      H('p', null, 'Auf jedem Debian-/Ubuntu-/Proxmox-System als root ausführen. Der Agent meldet Hardware, Netzwerk, Updates, Dienste, Ports, Docker und auf Hypervisoren alle VMs samt MAC – daraus ergibt sich, welche VM wo läuft.'),
      H('pre', { class: 'sys-cmd' }, setup.command), H('div', { class: 'sys-actions' }, btn('Befehl kopieren', () => copy(setup.command), { icon: 'copy', variant: 'solid', color: 'primary' })),
      H('p', { class: 'sys-muted small' }, `Server ${setup.agentUrl} · Zertifikat gepinnt · Agent v${setup.version} · Port ${setup.port}/TCP muss erreichbar sein. Für Maschinen unter „Maschinen“ geht es auch per Klick über SSH.`)), { wide: true });
  }
  async function installViaSsh(alias, b) {
    if (!await confirmBox(`Systemagent auf ${alias} per SSH installieren?`, 'Installieren', 'primary')) return;
    if (b) { b.disabled = true; b.lastChild.textContent = ' Installiere …'; }
    try { const r = await api('POST', `/api/sys/hosts/${encodeURIComponent(alias)}/install-agent`); toast(`Agent auf ${alias} installiert`, 'success'); modal(`Agent auf ${alias}`, H('pre', { class: 'sys-out' }, r.output)); setTimeout(() => { invAt = 0; render(); }, 4000); } catch (e) { errToast(e); if (b) { b.disabled = false; b.lastChild.textContent = 'Agent installieren'; } }
  }

  // Single-series line chart with crosshair + tooltip (one hue, 2 px line, recessive grid).
  function lineChart(points, key, o = {}) {
    const W = 320; const Hh = 92; const pad = { l: 30, r: 6, t: 8, b: 18 };
    const pts = points.filter((x) => x[key] != null);
    const wrap = H('figure', { class: 'sys-chart' }, H('figcaption', null, H('span', null, o.title), H('b', null, pts.length ? o.fmt(pts[pts.length - 1][key]) : '–')));
    if (pts.length < 2) { wrap.append(H('div', { class: 'sys-chart-empty' }, 'Noch zu wenig Messpunkte')); return wrap; }
    const t0 = pts[0].t; const t1 = pts[pts.length - 1].t;
    const max = o.max ?? Math.max(1, ...pts.map((x) => x[key])) * 1.15;
    const X = (t) => pad.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - pad.l - pad.r);
    const Y = (v) => pad.t + (1 - v / max) * (Hh - pad.t - pad.b);
    const ns = 'http://www.w3.org/2000/svg';
    const S = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
    const svg = S('svg', { viewBox: `0 0 ${W} ${Hh}`, class: 'sys-chart-svg', role: 'img', 'aria-label': `${o.title}, letzter Wert ${o.fmt(pts[pts.length - 1][key])}` });
    for (const f of [0, 0.5, 1]) {
      const v = max * f; const y = Y(v);
      svg.append(S('line', { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: 'grid' }));
      const tx = S('text', { x: pad.l - 4, y: y + 3, class: 'axis', 'text-anchor': 'end' }); tx.textContent = o.axis ? o.axis(v) : Math.round(v); svg.append(tx);
    }
    for (const [t, anchor] of [[t0, 'start'], [t1, 'end']]) { const tx = S('text', { x: X(t), y: Hh - 4, class: 'axis', 'text-anchor': anchor }); tx.textContent = new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); svg.append(tx); }
    const dPath = pts.map((x, i) => `${i ? 'L' : 'M'}${X(x.t).toFixed(1)},${Y(x[key]).toFixed(1)}`).join('');
    svg.append(S('path', { d: `${dPath}L${X(t1)},${Y(0)}L${X(t0)},${Y(0)}Z`, class: 'area' }), S('path', { d: dPath, class: 'line' }));
    const cross = S('line', { y1: pad.t, y2: Hh - pad.b, class: 'cross', visibility: 'hidden' });
    const mark = S('circle', { r: 4, class: 'mark', visibility: 'hidden' });
    svg.append(cross, mark);
    const tip = H('div', { class: 'sys-tip', hidden: true });
    const hit = S('rect', { x: pad.l, y: 0, width: W - pad.l - pad.r, height: Hh, class: 'hit' });
    const move = (ev) => {
      const r = svg.getBoundingClientRect(); const x = ((ev.clientX - r.left) / r.width) * W;
      let best = pts[0]; for (const q of pts) if (Math.abs(X(q.t) - x) < Math.abs(X(best.t) - x)) best = q;
      const cx = X(best.t); const cy = Y(best[key]);
      cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); mark.setAttribute('cx', cx); mark.setAttribute('cy', cy);
      cross.setAttribute('visibility', 'visible'); mark.setAttribute('visibility', 'visible');
      tip.hidden = false; tip.textContent = `${new Date(best.t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} · ${o.fmt(best[key])}`;
      tip.style.left = `${(cx / W) * 100}%`;
    };
    hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); mark.setAttribute('visibility', 'hidden'); });
    svg.append(hit);
    wrap.append(H('div', { class: 'sys-chart-plot' }, svg, tip));
    return wrap;
  }

  const kv = (pairs) => H('dl', { class: 'sys-kv' }, pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => [H('dt', null, k), H('dd', null, v)]));
  const JOB_NAMES = { update: 'System-Updates installieren', reboot: 'Neustart', shutdown: 'Herunterfahren', 'agent-update': 'Agent aktualisieren', facts: 'Daten neu melden', 'authorize-key': 'SSH-Schlüssel eingetragen', 'write-file': 'Datei geschrieben' };
  const jobChip = (j) => chip(j.state === 'done' ? 'ok' : j.state === 'failed' ? `Fehler ${j.code ?? ''}` : j.state === 'queued' ? 'wartet' : 'läuft', j.state === 'done' ? 'success' : j.state === 'failed' ? 'danger' : 'primary');

  async function openAgent(id, startTab = 'overview') {
    let a;
    try { a = await api('GET', `/api/sys/agents/${id}`); } catch (e) { return errToast(e); }
    const setup = await api('GET', '/api/sys/agents/setup').catch(() => ({}));
    const f = a.facts || {};
    const tabsDef = [['overview', 'Übersicht'], ['updates', `Updates${f.updates ? ` (${f.updates})` : ''}`], ['services', 'Dienste'], ['logs', 'Logs'], ['procs', 'Prozesse & Ports'], ['net', 'Netzwerk'], ['hw', 'Hardware'],
      ...(f.docker ? [['docker', `Docker (${f.docker.length})`]] : []), ...(f.hypervisor ? [['hv', `VMs (${f.hypervisor.guests?.length || 0})`]] : []), ['jobs', 'Befehle & Aufträge']];
    const content = H('div', { class: 'sys-agent-content' });
    const tabList = H('div', { class: 'ck-tabs__list', role: 'tablist' });
    const job = async (spec, msg) => {
      try { const j = await api('POST', `/api/sys/agents/${id}/jobs`, spec); toast(msg || 'Auftrag gesendet', 'success'); return j; } catch (e) { errToast(e); return null; }
    };
    const confirmJob = async (kind, text, label, color, extra = {}) => { if (await confirmBox(text, label, color)) { await job({ kind, ...extra }, `${label} ausgelöst`); show2('jobs'); } };
    const head = H('div', { class: 'sys-agent-head' },
      dot(a.online), chip(a.online ? 'online' : `offline · ${ago(a.lastSeen)}`, a.online ? 'success' : 'danger'), chip(agentKind(a), 'primary'),
      f.os?.name ? chip(f.os.name) : null, f.agentVersion ? chip(`Agent v${f.agentVersion}`, isOld(a, setup.version) ? 'warning' : 'default') : null,
      a.placement ? chip(`auf ${a.placement.hypervisor} · ${a.placement.guestType === 'lxc' ? 'CT' : 'VM'} ${a.placement.vmid}`, 'secondary') : null,
      f.rebootRequired ? chip('Neustart nötig', 'warning') : null);
    const actions = H('div', { class: 'sys-actions wrap' },
      btn('SSH-Terminal', () => openTerminalForAgent(a), { icon: 'chev', variant: 'solid', color: 'primary', disabled: !a.online }),
      btn('System-Updates', () => confirmJob('update', `Alle Updates auf ${a.hostname} installieren (apt full-upgrade)?`, 'Installieren', 'primary', { timeout: 3600 }), { icon: 'bolt', disabled: !a.online }),
      btn('Neustart', () => confirmJob('reboot', `${a.hostname} jetzt neu starten?`, 'Neu starten', 'warning'), { icon: 'logout', color: 'warning', disabled: !a.online }),
      btn('Herunterfahren', () => confirmJob('shutdown', `${a.hostname} herunterfahren? Danach ist er nur noch über Hypervisor/Konsole wieder einschaltbar.`, 'Herunterfahren', 'danger'), { icon: 'stop', color: 'danger', disabled: !a.online }),
      btn('Agent aktualisieren', () => job({ kind: 'agent-update' }, 'Agent lädt die neue Version'), { icon: 'upload', disabled: !a.online }),
      btn('Daten neu melden', async () => { await job({ kind: 'facts' }, 'Daten werden neu gemeldet'); setTimeout(() => { m.close(); openAgent(id, cur); }, 3500); }, { icon: 'eye', disabled: !a.online }),
      btn('Entfernen', async () => { if (await confirmBox(`Agent ${a.hostname} aus NovaClaude entfernen? Auf dem System danach: systemctl disable --now sysagent`, 'Entfernen')) { await api('DELETE', `/api/sys/agents/${id}`).catch(errToast); m.close(); invAt = 0; render(); } }, { icon: 'trash', color: 'danger', variant: 'light' }));
    let cur = startTab;
    const views = {
      overview: async () => {
        const pts = (await api('GET', `/api/sys/agents/${id}/metrics`).catch(() => ({ points: [] }))).points;
        const pct = (v) => `${Number(v).toFixed(0)} %`;
        return [
          H('div', { class: 'sys-charts' },
            lineChart(pts, 'cpu', { title: 'CPU', fmt: pct, max: 100, axis: (v) => `${Math.round(v)}` }), lineChart(pts, 'mem', { title: 'RAM', fmt: pct, max: 100, axis: (v) => `${Math.round(v)}` }),
            lineChart(pts, 'load', { title: 'Last (1 Min)', fmt: (v) => Number(v).toFixed(2), axis: (v) => v.toFixed(1) }), lineChart(pts, 'disk', { title: 'Disk /', fmt: pct, max: 100, axis: (v) => `${Math.round(v)}` })),
          H('div', { class: 'sys-cols' },
            card('System', kv([['Hostname', f.fqdn && f.fqdn !== f.hostname ? `${f.hostname} (${f.fqdn})` : f.hostname], ['Betriebssystem', f.os?.name], ['Kernel', f.os ? `${f.os.kernel} (${f.os.arch})` : null], ['Virtualisierung', f.virt],
              ['Gestartet', f.bootTime ? `${new Date(f.bootTime * 1000).toLocaleString('de-DE')} · ${fmtUp(f.uptime)}` : fmtUp(f.uptime)], ['Zeitzone', f.time ? `${f.time.timezone || '–'} · NTP ${f.time.ntp ? 'synchron' : 'nicht synchron'}` : null],
              ['CPU', f.cpu ? `${f.cpu.model} · ${f.cpu.threads} Threads` : null], ['Last', f.cpu ? f.cpu.load.map((x) => x.toFixed(2)).join(' / ') : null],
              ['RAM', f.mem ? `${fmtB(f.mem.total - f.mem.available)} von ${fmtB(f.mem.total)}` : null], ['Swap', f.mem?.swapTotal ? `${fmtB(f.mem.swapTotal - f.mem.swapFree)} von ${fmtB(f.mem.swapTotal)}` : 'keiner'],
              ['Dienste', f.services ? `${f.services.running} laufen · ${f.services.failed} fehlgeschlagen · ${f.services.total} gesamt` : null], ['Pakete', f.packages],
              ['Agent', `${f.agentVersion ? `v${f.agentVersion}` : '?'} · ${a.ip} · seit ${fmtTime(a.enrolled)}`]])),
            H('div', { class: 'sys-stack' },
              f.failedUnits?.length ? card('Fehlgeschlagene Dienste', H('div', { class: 'sys-actions wrap' }, f.failedUnits.map((u) => H('button', { class: 'ck-chip sys-chipbtn', 'data-color': 'danger', 'data-variant': 'flat', 'data-size': 'sm', onclick: () => { logPreset = { unit: u }; show2('logs'); } }, H('span', { class: 'ck-chip__content' }, u))))) : null,
              card('Angemeldet', [f.sessions?.current?.length ? H('ul', { class: 'sys-mini' }, f.sessions.current.map((s) => H('li', { class: 'mono' }, s))) : H('p', { class: 'sys-muted' }, 'Niemand angemeldet'),
                f.sessions?.last?.length ? H('details', null, H('summary', { class: 'sys-muted small' }, 'Letzte Anmeldungen'), H('pre', { class: 'sys-out' }, f.sessions.last.join('\n'))) : null]),
              f.temps?.length ? card('Temperaturen', kv(f.temps.map((t) => [t.name, `${t.c.toFixed(1)} °C`]))) : null,
              card('Notiz', (() => { const note = H('textarea', { rows: 3, placeholder: 'Notiz zu diesem System…' }, a.note || ''); return [note, H('div', { class: 'sys-actions' }, btn('Speichern', () => api('PUT', `/api/sys/agents/${id}`, { note: note.value }).then(() => toast('Gespeichert', 'success'), errToast)))]; })()))),
        ];
      },
      updates: async () => {
        const pk = f.upgradable || [];
        return [
          H('div', { class: 'sys-toolbar' }, H('p', { class: 'grow sys-muted' }, f.updates == null ? 'Updatestand unbekannt (kein apt?)' : f.updates ? `${f.updates} Pakete können aktualisiert werden, davon ${f.securityUpdates} Sicherheitsupdates.` : 'System ist aktuell.'),
            btn('Paketlisten neu laden', async () => { await job({ kind: 'shell', command: 'apt-get update -qq && echo Paketlisten aktualisiert', label: 'apt update' }); await job({ kind: 'facts' }); setTimeout(() => { m.close(); openAgent(id, 'updates'); }, 8000); }, { icon: 'eye', disabled: !a.online }),
            btn('Alle installieren', () => confirmJob('update', `${f.updates || 'Alle'} Updates auf ${a.hostname} installieren?`, 'Installieren', 'primary', { timeout: 3600 }), { icon: 'bolt', variant: 'solid', color: 'primary', disabled: !a.online || !f.updates })),
          f.rebootRequired ? H('div', { class: 'ck-alert', 'data-color': 'warning', 'data-variant': 'flat' }, H('div', { class: 'ck-alert__title' }, 'Neustart erforderlich'), H('div', { class: 'ck-alert__desc' }, 'Nach den letzten Updates (z. B. Kernel) braucht das System einen Neustart.')) : null,
          table(['Paket', 'Installiert', 'Neu', 'Quelle', ''], pk.map((x) => H('tr', null, H('td', null, H('b', null, x.name)), H('td', { class: 'mono small' }, x.from || '–'), H('td', { class: 'mono small' }, x.to), H('td', { class: 'small sys-muted' }, x.repo), H('td', null, x.security ? chip('Sicherheit', 'danger') : null))), { empty: f.updates ? 'Paketliste kommt mit Agent v1.1' : 'Keine Updates' }),
        ];
      },
      services: async () => {
        const box = H('div', null, H('p', { class: 'sys-muted' }, 'Lade Dienste …'));
        let filter = 'running'; let q = '';
        const load2 = async () => {
          let r; try { r = await api('GET', `/api/sys/agents/${id}/services`); } catch (e) { put(box, H('p', { class: 'sys-err' }, e.message)); return; }
          const draw = () => {
            const list = r.services.filter((s) => (filter === 'all' || (filter === 'running' ? s.sub === 'running' : filter === 'failed' ? s.active === 'failed' : s.sub !== 'running')) && (!q || `${s.unit} ${s.description}`.toLowerCase().includes(q)));
            const act = async (s, action) => {
              if (['stop', 'disable', 'restart'].includes(action) && !await confirmBox(`${s.unit}: ${action}?`, action, 'warning')) return;
              try { const o = await api('POST', `/api/sys/agents/${id}/service`, { unit: s.unit, action }); if (action === 'status' || o.code) modal(`${s.unit} · ${action}`, H('pre', { class: 'sys-out tall' }, o.output), { wide: true }); else toast(`${s.unit}: ${o.output.trim() || 'ok'}`, 'success'); if (action !== 'status') load2(); } catch (e) { errToast(e); }
            };
            put(tbody, list.map((s) => H('tr', null,
              H('td', null, H('span', { class: 'sys-name' }, H('span', { class: `sys-dot ${s.sub === 'running' ? 'on' : s.active === 'failed' ? 'off' : ''}` }), H('b', null, s.unit.replace(/\.service$/, ''))), H('div', { class: 'sys-muted small' }, s.description)),
              H('td', null, chip(s.sub, s.sub === 'running' ? 'success' : s.active === 'failed' ? 'danger' : 'default')), H('td', { class: 'small' }, s.enabled || '–'),
              H('td', { class: 'sys-vm-actions' }, btn('', () => act(s, 'status'), { icon: 'eye', iconOnly: true, title: 'Status', variant: 'light' }), btn('', () => { logPreset = { unit: s.unit }; show2('logs'); }, { icon: 'note', iconOnly: true, title: 'Logs', variant: 'light' }),
                s.sub === 'running' ? [btn('', () => act(s, 'restart'), { icon: 'bolt', iconOnly: true, title: 'Neu starten', variant: 'light' }), btn('', () => act(s, 'stop'), { icon: 'stop', iconOnly: true, title: 'Stoppen', variant: 'light', color: 'danger' })]
                  : btn('', () => act(s, 'start'), { icon: 'send', iconOnly: true, title: 'Starten', variant: 'light', color: 'success' }),
                s.enabled === 'enabled' ? btn('', () => act(s, 'disable'), { icon: 'x', iconOnly: true, title: 'Deaktivieren', variant: 'light' }) : ['disabled'].includes(s.enabled) ? btn('', () => act(s, 'enable'), { icon: 'check', iconOnly: true, title: 'Aktivieren', variant: 'light' }) : null))));
            count.textContent = `${list.length} von ${r.services.length}`;
          };
          const tbody = H('tbody'); const count = H('span', { class: 'sys-muted small' });
          const qi = input('q', { placeholder: 'Dienst suchen…' }); qi.addEventListener('input', () => { q = qi.value.toLowerCase(); draw(); });
          const seg = H('div', { class: 'ck-segmented', 'data-size': 'sm' }, [['running', 'Laufend'], ['failed', 'Fehler'], ['inactive', 'Inaktiv'], ['all', 'Alle']].map(([k, l]) => H('button', { type: 'button', class: 'ck-segmented__item', 'data-selected': k === filter ? '' : null, onclick: (e) => { filter = k; for (const c of seg.children) c.toggleAttribute('data-selected', c === e.currentTarget); draw(); } }, l)));
          put(box, H('div', { class: 'sys-toolbar' }, seg, H('div', { class: 'sys-search' }, qi), count, btn('', load2, { icon: 'eye', iconOnly: true, title: 'Neu laden', variant: 'light' })),
            H('div', { class: 'ck-table-wrap sys-table' }, H('table', { class: 'ck-table', 'data-compact': '' }, H('thead', null, H('tr', null, ['Dienst', 'Zustand', 'Autostart', ''].map((x) => H('th', null, x)))), tbody)));
          draw();
        };
        if (a.online) load2(); else put(box, H('p', { class: 'sys-muted' }, 'Agent ist offline.'));
        return box;
      },
      logs: async () => {
        const pr = logPreset || {}; logPreset = null;
        const f2 = H('form', { class: 'sys-logform' },
          field('Dienst', input('unit', { value: pr.unit || '', placeholder: 'alle, z. B. ssh.service' })),
          field('Priorität', select('priority', [['', 'alle'], ['3', 'Fehler'], ['4', 'Warnungen'], ['6', 'Info']], pr.priority || '')),
          field('Zeilen', select('lines', [['100', '100'], ['300', '300'], ['1000', '1000'], ['3000', '3000']], '300')),
          field('Seit', select('since', [['', 'beliebig'], ['-15 min', '15 Min'], ['-1 hour', '1 Std'], ['today', 'heute'], ['-1 day', '24 Std'], ['-7 days', '7 Tage']], '')),
          field('Suche', input('grep', { placeholder: 'Text oder Regex' })),
          H('div', { class: 'sys-actions wrap sys-logopts' }, sw('boot', 'Nur aktueller Boot', false), sw('kernel', 'Kernel', false), btn('Anzeigen', null, { type: 'submit', variant: 'solid', color: 'primary' })));
        const out = H('pre', { class: 'sys-log' }, a.online ? 'Lade …' : 'Agent ist offline.');
        const go = async () => {
          const b = Object.fromEntries(new FormData(f2)); b.boot = f2.boot.checked; b.kernel = f2.kernel.checked;
          out.textContent = 'Lade …';
          try {
            const r = await api('POST', `/api/sys/agents/${id}/logs`, b);
            out.replaceChildren(...String(r.output || '(keine Einträge)').split('\n').map((l) => H('span', { class: /\b(error|failed|fatal|crit|panic|denied)\b/i.test(l) ? 'e' : /\b(warn|warning)\b/i.test(l) ? 'w' : '' }, `${l}\n`)));
            out.scrollTop = out.scrollHeight;
          } catch (e) { out.textContent = e.message; }
        };
        f2.addEventListener('submit', (e) => { e.preventDefault(); go(); });
        if (a.online) go();
        return [f2, out, H('div', { class: 'sys-actions' }, btn('Kopieren', () => copy(out.textContent), { icon: 'copy', variant: 'light' }))];
      },
      procs: async () => [
        H('div', { class: 'sys-cols' },
          card('Top-Prozesse (CPU)', table(['PID', 'Benutzer', 'CPU', 'RAM', 'Befehl'], (f.procs || []).map((p) => H('tr', null, H('td', { class: 'mono small' }, p.pid), H('td', { class: 'small' }, p.user), H('td', null, `${p.cpu.toFixed(1)} %`), H('td', null, fmtB(p.rss)), H('td', { class: 'mono small' }, p.cmd))), { empty: 'Kommt mit Agent v1.1' })),
          card(`Offene Ports (${(f.ports || []).length})`, table(['Proto', 'Adresse', 'Port', 'Prozess'], (f.ports || []).map((p) => H('tr', null, H('td', null, p.proto), H('td', { class: 'mono small' }, p.addr), H('td', { class: 'mono' }, H('b', null, p.port)), H('td', { class: 'small' }, p.process || '–'))), { empty: 'Kommt mit Agent v1.1' }))),
      ],
      net: async () => [
        card('Schnittstellen', table(['Name', 'MAC', 'Adressen', 'Speed', 'Empfangen', 'Gesendet', 'Fehler'], (f.net?.interfaces || []).map((i) => {
          const io = f.netIo?.[i.name] || {};
          return H('tr', null, H('td', null, H('span', { class: 'sys-name' }, H('span', { class: `sys-dot ${i.state === 'UP' ? 'on' : ''}` }), H('b', null, i.name))), H('td', { class: 'mono small' }, i.mac || '–'), H('td', { class: 'mono small' }, i.addrs.join(', ') || '–'),
            H('td', { class: 'small' }, io.speed ? `${io.speed >= 1000 ? `${io.speed / 1000} G` : `${io.speed} M`}bit/s` : '–'), H('td', null, io.rx != null ? fmtB(io.rx) : '–'), H('td', null, io.tx != null ? fmtB(io.tx) : '–'), H('td', { class: 'small' }, io.rx != null ? `${io.rxErr + io.txErr} / ${io.rxDrop} verw.` : '–'));
        }))),
        H('div', { class: 'sys-cols' },
          card('Routen', [table(['Ziel', 'Gateway', 'Gerät', 'Metrik'], (f.routes || []).map((r) => H('tr', null, H('td', { class: 'mono small' }, r.dst), H('td', { class: 'mono small' }, r.gw || '–'), H('td', null, r.dev), H('td', { class: 'small' }, r.metric ?? '–')))), H('p', { class: 'sys-muted small' }, `DNS ${(f.net?.dns || []).join(', ') || '–'}`)]),
          card(`Nachbarn / ARP (${(f.neighbors || []).length})`, table(['IP', 'MAC', 'Gerät', 'Zustand'], (f.neighbors || []).map((n) => H('tr', null, H('td', { class: 'mono small' }, n.ip), H('td', { class: 'mono small' }, n.mac), H('td', null, n.dev), H('td', { class: 'small' }, n.state)))))),
      ],
      hw: async () => [
        H('div', { class: 'sys-cols' },
          card('Hardware', kv([['Hersteller', f.dmi?.sys_vendor], ['Modell', f.dmi?.product_name], ['Seriennummer', f.dmi?.product_serial], ['UUID', f.dmi?.product_uuid], ['Mainboard', [f.dmi?.board_vendor, f.dmi?.board_name].filter(Boolean).join(' ')], ['BIOS', f.dmi?.bios_version], ['CPU', f.cpu?.model], ['Threads', f.cpu?.threads], ['RAM', fmtB(f.mem?.total)], ['Machine-ID', f.machineId]])),
          card('Laufwerke', table(['Gerät', 'Größe', 'Modell', 'Art'], (f.blockDevices || []).map((b) => H('tr', null, H('td', { class: 'mono' }, b.name), H('td', null, fmtB(b.size)), H('td', { class: 'small' }, [b.model, b.serial].filter(Boolean).join(' · ') || '–'), H('td', null, b.rota ? 'HDD' : 'SSD/virtuell')))))),
        card('Dateisysteme', H('div', { class: 'sys-disks' }, (f.disks || []).map((x) => { const pc = (1 - x.free / x.size) * 100; return H('div', null, H('div', { class: 'sys-disk-row' }, H('span', null, H('code', null, x.mount), H('span', { class: 'sys-muted small' }, ` ${x.dev}`)), H('span', { class: 'sys-muted small' }, `${x.fs} · ${fmtB(x.size - x.free)} / ${fmtB(x.size)} · ${pc.toFixed(0)} %`)), bar(pc)); }))),
        f.storage?.zpools?.length ? card('ZFS-Pools', table(['Pool', 'Größe', 'Belegt', 'Frei', 'Zustand'], f.storage.zpools.map((z) => H('tr', null, H('td', null, z.name), H('td', null, z.size), H('td', null, z.alloc), H('td', null, z.free), H('td', null, chip(z.health, z.health === 'ONLINE' ? 'success' : 'danger')))))) : null,
        f.storage?.mdstat ? card('Software-RAID', H('pre', { class: 'sys-out' }, f.storage.mdstat)) : null,
      ],
      docker: async () => [table(['Name', 'Image', 'Status', ''], (f.docker || []).map((c) => H('tr', null, H('td', null, H('b', null, c.name)), H('td', { class: 'small mono' }, c.image), H('td', null, chip(c.status, c.state === 'running' ? 'success' : 'default')),
        H('td', { class: 'sys-vm-actions' }, btn('', async () => { const r = await job({ kind: 'shell', command: `docker logs --tail 300 ${c.name.replace(/[^\w.-]/g, '')} 2>&1`, label: `docker logs ${c.name}` }); if (r) watchJob(r.id, `docker logs ${c.name}`); }, { icon: 'note', iconOnly: true, title: 'Logs', variant: 'light' }),
          btn('', async () => { if (await confirmBox(`Container ${c.name} neu starten?`, 'Neu starten', 'warning')) { const r = await job({ kind: 'shell', command: `docker restart ${c.name.replace(/[^\w.-]/g, '')}` }); if (r) watchJob(r.id, `docker restart ${c.name}`); } }, { icon: 'bolt', iconOnly: true, title: 'Neu starten', variant: 'light' })))))],
      hv: async () => [table(['', 'ID', 'Name', 'Typ', 'CPU', 'RAM', 'MAC', 'Agent'], (f.hypervisor.guests || []).sort((x, y) => x.vmid - y.vmid).map((g) => {
        const ga = (inv?.agents || []).find((x) => x.placement && String(x.placement.vmid) === String(g.vmid) && x.placement.node === (f.hypervisor.node || a.hostname));
        return H('tr', { class: ga ? 'link' : '', onclick: ga ? () => { m.close(); openAgent(ga.id); } : null }, H('td', null, H('span', { class: `sys-dot ${g.status === 'running' ? 'on' : 'off'}` })), H('td', { class: 'mono' }, g.vmid), H('td', null, H('b', null, g.name)), H('td', null, g.type), H('td', null, g.cpus ?? '–'), H('td', null, g.mem ? fmtB(g.mem) : '–'), H('td', { class: 'mono small' }, (g.macs || []).join(', ')), H('td', null, ga ? chip(ga.hostname, ga.online ? 'success' : 'danger') : '–'));
      }))],
      jobs: async () => {
        const jobsBox = H('div');
        const renderJobs = (jobs) => put(jobsBox, jobs.length ? H('ul', { class: 'sys-jobs' }, jobs.slice(0, 40).map((j) => H('li', null,
          H('details', null, H('summary', null, jobChip(j), H('b', null, j.kind === 'shell' ? (j.label || j.command) : JOB_NAMES[j.kind] || j.kind), H('span', { class: 'sys-muted small' }, `${j.by || ''} · ${fmtTime(j.created)}`)), H('pre', { class: 'sys-out' }, j.output || (j.state === 'done' ? '(keine Ausgabe)' : '… läuft')))))) : H('p', { class: 'sys-muted' }, 'Noch keine Aufträge'));
        const poll = async () => { const r = await api('GET', `/api/sys/jobs?agent=${id}`).catch(() => null); if (!r || !document.body.contains(jobsBox)) return; renderJobs(r.jobs); if (r.jobs.some((j) => ['queued', 'running'].includes(j.state))) setTimeout(poll, 2000); };
        poll();
        const cmdIn = input('cmd', { placeholder: 'Befehl als root, z. B. systemctl status nginx' });
        const runCmd = async () => { if (!cmdIn.value.trim()) return; await job({ kind: 'shell', command: cmdIn.value }); cmdIn.value = ''; setTimeout(poll, 600); };
        cmdIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') runCmd(); });
        const quick = [['Speicher', 'df -h -x tmpfs -x devtmpfs'], ['RAM', 'free -h'], ['Uptime', 'uptime'], ['Fehler im Journal', 'journalctl -p 3 -b --no-pager -n 50'], ['Docker', 'docker ps -a'], ['Netzwerk', 'ip -br a; ip r'], ['Größte Ordner /var', 'du -xh --max-depth=2 /var 2>/dev/null | sort -rh | head -20']];
        return [H('div', { class: 'sys-row' }, cmdIn, btn('Ausführen', runCmd, { variant: 'solid', color: 'primary', disabled: !a.online })),
          H('div', { class: 'sys-actions wrap' }, quick.map(([l, c]) => btn(l, () => { cmdIn.value = c; runCmd(); }, { variant: 'light', disabled: !a.online }))), jobsBox];
      },
    };
    let logPreset = null;
    async function show2(t) {
      cur = t;
      for (const b of tabList.children) { const on = b.dataset.t === t; b.setAttribute('aria-selected', on); b.toggleAttribute('data-selected', on); }
      put(content, H('p', { class: 'sys-muted' }, 'Lade …'));
      try { put(content, await views[t]()); } catch (e) { put(content, H('p', { class: 'sys-err' }, e.message)); }
    }
    for (const [k, l] of tabsDef) tabList.append(H('button', { class: 'ck-tabs__tab', role: 'tab', 'data-t': k, onclick: () => show2(k) }, l));
    const body = H('div', { class: 'sys-agent' }, head, actions, H('div', { class: 'ck-tabs sys-subtabs', 'data-variant': 'underlined', 'data-size': 'sm' }, tabList), content);
    const m = modal(a.hostname, body, { big: true });
    show2(tabsDef.some(([k]) => k === startTab) ? startTab : 'overview');
  }

  function watchJob(jobId, title) {
    const pre = H('pre', { class: 'sys-out tall' }, '… läuft'); let stop = false;
    const m = modal(title, pre, { wide: true, onclose: () => { stop = true; } });
    const tick = async () => { if (stop) return; const j = await api('GET', `/api/sys/jobs/${jobId}`).catch(() => null); if (!j) return; pre.textContent = j.output || '… läuft'; if (!['done', 'failed'].includes(j.state)) setTimeout(tick, 1500); };
    tick(); return m;
  }

  async function openTerminalForAgent(a) {
    try {
      const r = await api('POST', `/api/sys/agents/${a.id}/ssh`);
      for (const d of document.querySelectorAll('.sys-modal')) d.remove();
      openTerminal(r.target || `host:${r.alias}`, r.alias || a.hostname);
    } catch (e) { errToast(e); }
  }
  function openTerminal(target, label) {
    if (root.hidden) document.querySelector('[data-view="sys"]')?.click();
    setTab('terminal');
    const ex = sessions.find((s) => s.target === target);
    if (ex) activate(ex); else openSession(target, label);
  }

  // ---------- Netzwerk ----------
  let netSub = localStorage.getItem('cw.sysNet') || 'infos';
  let devFilter = { q: '', state: '' };
  let planCidr = '';
  async function renderNetwork() {
    const p = panes.network;
    const subs = [['infos', 'Infos'], ['info', 'Dieser Server'], ['devices', 'Geräte'], ['scans', 'Scans'], ['plan', 'IP-Plan'], ['tailscale', 'Tailscale'], ['tools', 'Werkzeuge']];
    const seg = H('div', { class: 'ck-segmented sys-netseg', 'data-size': 'sm' }, subs.map(([k, l]) => H('button', { type: 'button', class: 'ck-segmented__item', 'data-selected': k === netSub ? '' : null, onclick: () => { netSub = k; localStorage.setItem('cw.sysNet', k); renderNetwork(); } }, l)));
    const body = H('div', { class: 'sys-pane' }, H('p', { class: 'sys-muted' }, 'Lade …'));
    put(p, seg, body);
    try { put(body, await ({ infos: netWatch, info: netInfo, devices: netDevices, scans: netScans, plan: netPlan, tailscale: netTailscale, tools: netTools })[netSub]()); } catch (e) { put(body, H('p', { class: 'sys-err' }, e.message)); }
  }
  let netCache = null;
  const getNet = async (force) => { if (force || !netCache || Date.now() - netCache.at > 20e3) netCache = { at: Date.now(), d: await api('GET', '/api/sys/net/info') }; return netCache.d; };

  async function netInfo() {
    const d = await getNet(true);
    const lat = (host) => d.latency.find((x) => x.host === host);
    const latChip = (l) => (l ? (l.ok ? chip(`${l.avg?.toFixed(1)} ms`, l.avg > 50 ? 'warning' : 'success') : chip('keine Antwort', 'danger')) : null);
    const pub = d.publicIp;
    const stat = (label, value, sub, color = 'default') => H('div', { class: 'ck-stat sys-stat', 'data-variant': 'card', 'data-bordered': '', 'data-color': color, 'data-size': 'sm' }, H('span', { class: 'ck-stat__label' }, label), H('span', { class: 'ck-stat__value sys-stat-sm' }, value), sub ? H('span', { class: 'sys-muted small' }, sub) : null);
    const inet = lat('1.1.1.1');
    const ifaces = d.ifaces.filter((i) => !/^veth/.test(i.name));
    return [
      H('div', { class: 'sys-stats' },
        stat('Öffentliche IP', pub?.ip || '–', pub ? `${pub.org || ''}${pub.city ? ` · ${pub.city}` : ''}` : 'nicht ermittelbar', 'primary'),
        stat('Internet', inet?.ok ? `${inet.avg.toFixed(1)} ms` : 'offline', 'Ping 1.1.1.1', inet?.ok ? 'success' : 'danger'),
        stat('DNS', d.dnsOk ? 'funktioniert' : 'Fehler', d.dns.join(', '), d.dnsOk ? 'success' : 'danger'),
        stat('Gateway', d.gateways.join(', ') || '–', d.gateways.map((g) => { const l = lat(g); return l?.ok ? `${l.avg.toFixed(1)} ms` : 'kein Ping'; }).join(' · ')),
        stat('Tailscale', d.tailscale ? d.tailscale.backend : 'aus', d.tailscale ? `${d.tailscale.peers.filter((x) => x.online).length}/${d.tailscale.peers.length} Geräte online` : '', d.tailscale?.backend === 'Running' ? 'success' : 'default')),
      card(`Schnittstellen von ${d.hostname}`, table(['Name', 'Zustand', 'Adressen', 'MAC', 'Speed / MTU', 'Empfangen', 'Gesendet', 'Fehler'], ifaces.map((i) => H('tr', null,
        H('td', null, H('b', null, i.name), H('div', { class: 'sys-muted small' }, i.kind)), H('td', null, chip(i.state, i.state === 'UP' ? 'success' : i.state === 'UNKNOWN' ? 'default' : 'danger')),
        H('td', { class: 'mono small' }, i.addrs.map((x) => H('div', null, x.addr, x.dynamic ? H('span', { class: 'sys-muted' }, ' dhcp') : null))), H('td', { class: 'mono small' }, i.mac || '–'),
        H('td', { class: 'small' }, `${i.speed ? `${i.speed >= 1000 ? `${i.speed / 1000} G` : `${i.speed} M`}bit/s` : '–'} · ${i.mtu}`), H('td', null, i.stats ? fmtB(i.stats.rx) : '–'), H('td', null, i.stats ? fmtB(i.stats.tx) : '–'),
        H('td', { class: 'small' }, i.stats ? `${i.stats.rxErr + i.stats.txErr} / ${i.stats.rxDrop}` : '–'))))),
      H('div', { class: 'sys-cols' },
        card('Routen', table(['Ziel', 'Gateway', 'Gerät', 'Quelle', 'Metrik'], d.routes.map((r) => H('tr', null, H('td', { class: 'mono small' }, H('b', null, r.dst)), H('td', { class: 'mono small' }, r.gw || '–'), H('td', null, r.dev), H('td', { class: 'mono small' }, r.src || '–'), H('td', { class: 'small' }, r.metric ?? '–'))))),
        card('DNS & Erreichbarkeit', [kv([['Resolver', d.dns.join(', ')], ['Suchdomäne', d.search || '–'], ['Namensauflösung', d.dnsOk ? 'ok' : 'Fehler'], ['Öffentlicher Name', pub?.hostname], ['Provider', pub?.org], ['Standort', pub ? [pub.city, pub.country].filter(Boolean).join(', ') : null]]),
          H('ul', { class: 'sys-mini' }, d.latency.map((l) => H('li', null, H('code', null, l.host), H('span', { class: 'grow' }), l.loss && l.ok ? H('span', { class: 'sys-muted small' }, `${l.loss} % Verlust `) : null, latChip(l))))])),
      H('div', { class: 'sys-cols' },
        card('Firewall', d.firewall.length ? [table(['Schnittstelle', 'Regel', 'Aktion', 'Pakete'], d.firewall.map((r) => H('tr', null, H('td', null, r.iface), H('td', { class: 'small' }, r.comment || r.match), H('td', null, chip(r.action, r.action === 'accept' ? 'success' : 'danger')), H('td', { class: 'small' }, r.packets ? r.packets.toLocaleString('de-DE') : '–')))),
          H('p', { class: 'sys-muted small' }, 'ens19 (Intranet): eingehend nur Antworten auf Verbindungen von hier.')] : H('p', { class: 'sys-muted' }, 'Keine eigene Firewall-Tabelle aktiv.')),
        card(`Lauschende Ports (${d.listen.length})`, table(['Proto', 'Adresse', 'Port', 'Prozess'], d.listen.map((x) => H('tr', null, H('td', null, x.proto), H('td', { class: 'mono small' }, x.addr), H('td', { class: 'mono' }, H('b', null, x.port)), H('td', { class: 'small' }, x.process)))))),
      card(`ARP / Nachbarn (${d.neighbors.length})`, table(['IP', 'MAC', 'Gerät', 'Zustand'], d.neighbors.map((n) => H('tr', null, H('td', { class: 'mono small' }, n.ip), H('td', { class: 'mono small' }, n.mac), H('td', null, n.dev), H('td', { class: 'small' }, n.state))))),
    ];
  }

  async function netTailscale() {
    const d = await getNet();
    const t = d.tailscale;
    if (!t) return H('p', { class: 'sys-muted' }, 'Tailscale läuft auf diesem Server nicht.');
    return [
      card(`Tailnet ${t.tailnet || ''}`, kv([['Zustand', t.backend], ['Version', t.version], ['Dieses Gerät', `${t.self.name} · ${(t.self.ips || []).join(', ')}`], ['MagicDNS', t.self.dns], ['Relay (DERP)', t.self.relay]])),
      card(`Geräte (${t.peers.length})`, table(['', 'Name', 'Tailscale-IP', 'System', 'Verbindung', 'Routen', 'Zuletzt', 'Traffic'], t.peers.map((x) => H('tr', null,
        H('td', null, dot(x.online)), H('td', null, H('b', null, x.name), H('div', { class: 'sys-muted small' }, x.dns.replace(/\.$/, ''))), H('td', { class: 'mono small' }, (x.ips || [])[0]), H('td', null, x.os),
        H('td', { class: 'small' }, x.online ? (x.direct ? `direkt ${x.curAddr}` : `über Relay ${x.relay}`) : '–'), H('td', { class: 'small mono' }, [...(x.routes || []), x.exitNodeOption ? 'Exit-Node' : null].filter(Boolean).join(', ') || '–'),
        H('td', { class: 'small sys-muted' }, x.online ? 'jetzt' : x.lastSeen && !x.lastSeen.startsWith('0001') ? ago(Date.parse(x.lastSeen)) : '–'), H('td', { class: 'small' }, `↓ ${fmtB(x.rx)} ↑ ${fmtB(x.tx)}`))))),
    ];
  }

  async function netDevices() {
    const r = await api('GET', '/api/sys/discovery');
    const box = H('div', { class: 'sys-pane' });
    const st = r.state;
    const scanBtn = btn(st.running ? `Scan läuft … ${st.progress} %` : 'Jetzt scannen', async () => { try { await api('POST', '/api/sys/discovery/scan', {}); toast('Scan gestartet', 'success'); pollScan(); } catch (e) { errToast(e); } }, { icon: 'eye', variant: 'solid', color: 'primary', disabled: st.running });
    const pollScan = async () => { const s = (await api('GET', '/api/sys/discovery').catch(() => null))?.state; if (!s || netSub !== 'devices' || tab !== 'network') return; if (s.running) { scanBtn.disabled = true; scanBtn.lastChild.textContent = `Scan läuft … ${s.progress} % (${s.current})`; setTimeout(pollScan, 2000); } else renderNetwork(); };
    if (st.running) setTimeout(pollScan, 2000);
    const q = input('q', { value: devFilter.q, placeholder: 'IP, MAC, Name, Hersteller…' });
    const stSel = select('state', [['', 'Alle'], ['online', 'Online'], ['offline', 'Offline'], ['unknown', 'Unbekannt (ohne Agent/Inventar)'], ['agent', 'Mit Agent']], devFilter.state);
    const tbody = H('tbody');
    const invAssets = (await loadInv()).assets;
    const known = (dv) => dv.agentId || invAssets.some((a) => (a.mac && a.mac.toLowerCase() === dv.mac) || (a.ip && a.ip === dv.ip));
    const draw = () => {
      const qq = devFilter.q.toLowerCase();
      const list = r.devices.filter((dv) => !dv.ignored && (!devFilter.state || (devFilter.state === 'online' ? dv.online : devFilter.state === 'offline' ? !dv.online : devFilter.state === 'agent' ? dv.agentId : !known(dv)))
        && (!qq || `${dv.ip} ${dv.mac} ${dv.label || ''} ${dv.hostname || ''} ${dv.vendor || ''} ${dv.agentName || ''}`.toLowerCase().includes(qq)));
      put(tbody, list.length ? list.map((dv) => H('tr', { class: 'link', onclick: () => openDevice(dv) },
        H('td', null, dot(dv.online)), H('td', { class: 'mono' }, H('b', null, dv.ip)),
        H('td', null, dv.label || dv.agentName || dv.hostname || H('span', { class: 'sys-muted' }, '–'), dv.type ? H('div', { class: 'sys-muted small' }, dv.type) : null),
        H('td', { class: 'mono small' }, dv.mac || '–'), H('td', { class: 'small' }, dv.vendor || '–'),
        H('td', null, dv.agentId ? chip('Agent', 'success') : known(dv) ? chip('Inventar', 'primary') : chip('neu', 'warning'), dv.ports?.length ? chip(`${dv.ports.length} Ports`) : null),
        H('td', { class: 'small sys-muted' }, ago(dv.lastSeen)))) : H('tr', null, H('td', { colspan: 7, class: 'sys-muted' }, r.devices.length ? 'Nichts gefunden' : 'Noch keine Geräte – starte einen Scan.')));
      cnt.textContent = `${list.length} von ${r.devices.filter((x) => !x.ignored).length}`;
    };
    const cnt = H('span', { class: 'sys-muted small' });
    q.addEventListener('input', () => { devFilter.q = q.value; draw(); });
    stSel.addEventListener('change', () => { devFilter.state = stSel.value; draw(); });
    const nets = r.config.subnets.filter((s) => s.enabled).map((s) => s.cidr).join(', ');
    put(box,
      H('div', { class: 'sys-toolbar' }, H('div', { class: 'sys-search' }, q), stSel, cnt, scanBtn),
      st.lastError ? H('div', { class: 'ck-alert', 'data-color': 'danger', 'data-variant': 'flat' }, H('div', { class: 'ck-alert__desc' }, `Letzter Scan: ${st.lastError}`)) : null,
      H('div', { class: 'ck-table-wrap sys-table' }, H('table', { class: 'ck-table', 'data-hoverable': '', 'data-compact': '' }, H('thead', null, H('tr', null, ['', 'IP', 'Name', 'MAC', 'Hersteller', 'Status', 'Gesehen'].map((x) => H('th', null, x)))), tbody)),
      H('p', { class: 'sys-muted small' }, `Quellen: nmap-Scan von ${nets || '–'} (${r.config.intervalHours ? `alle ${r.config.intervalHours} Std` : 'nur manuell'}, zuletzt ${ago(st.lastScan)}) und die ARP-Tabellen aller Agenten. Subnetze unter Einstellungen.`));
    draw();
    return box;
  }

  function openDevice(dv) {
    const f = H('form', { class: 'sys-form' }, H('div', { class: 'sys-grid' }, field('Bezeichnung', input('label', { value: dv.label || '', placeholder: dv.hostname || dv.vendor || '' })), field('Typ', select('type', [['', '–'], ...(inv?.types || []).map((t) => [t, t])], dv.type || ''))), field('Notiz', H('textarea', { name: 'notes', rows: 2 }, dv.notes || '')));
    const portsBox = H('div', null, dv.ports?.length ? table(['Port', 'Dienst', 'Version'], dv.ports.map((x) => H('tr', null, H('td', { class: 'mono' }, `${x.port}/${x.proto}`), H('td', null, x.service), H('td', { class: 'small' }, x.product || '–')))) : H('p', { class: 'sys-muted' }, dv.portsAt ? 'Keine offenen Ports gefunden.' : 'Noch nicht gescannt.'));
    const save2 = async () => { try { await api('PUT', `/api/sys/discovery/devices/${encodeURIComponent(dv.key)}`, Object.fromEntries(new FormData(f))); toast('Gespeichert', 'success'); m.close(); renderNetwork(); } catch (e) { errToast(e); } };
    const m = modal(dv.label || dv.hostname || dv.ip, [
      H('div', { class: 'sys-agent-head' }, dot(dv.online), chip(dv.online ? 'online' : 'offline', dv.online ? 'success' : 'danger'), dv.agentId ? chip(`Agent ${dv.agentName}`, 'success') : null, dv.vendor ? chip(dv.vendor) : null),
      kv([['IP', dv.ip], ['Frühere IPs', (dv.prevIps || []).join(', ')], ['MAC', dv.mac], ['Hersteller', dv.vendor], ['DNS-Name', dv.hostname], ['Betriebssystem', dv.os], ['Antwortzeit', dv.latency != null ? `${dv.latency.toFixed(2)} ms` : null], ['Zuerst gesehen', fmtTime(dv.firstSeen)], ['Zuletzt gesehen', ago(dv.lastSeen)], ['Quellen', (dv.sources || []).join(', ')]]),
      H('h4', { class: 'sys-h4' }, 'Offene Ports', dv.portsAt ? H('span', { class: 'sys-muted small' }, ` · ${ago(dv.portsAt)}`) : null), portsBox, f,
    ], {
      wide: true,
      actions: [
        btn('Port-/OS-Scan', async (e) => { const b = e.currentTarget; b.disabled = true; b.lastChild.textContent = ' Scanne … (bis 1 Min)'; try { const r2 = await api('POST', `/api/sys/discovery/devices/${encodeURIComponent(dv.key)}/scan`); m.close(); openDevice({ ...dv, ...r2 }); } catch (err) { errToast(err); b.disabled = false; } }, { icon: 'eye' }),
        btn('Ins Inventar', () => { m.close(); editAsset({ name: dv.label || dv.hostname || dv.ip, ip: dv.ip, mac: dv.mac, manufacturer: dv.vendor || '', type: dv.type || 'sonstiges', notes: dv.notes || '', _new: true }, inv?.types || []); }, { icon: 'plus', disabled: !!dv.agentId }),
        dv.agentId ? btn('Agent öffnen', () => { m.close(); openAgent(dv.agentId); }, { icon: 'plug' }) : null,
        btn('Ausblenden', async () => { await api('PUT', `/api/sys/discovery/devices/${encodeURIComponent(dv.key)}`, { ignored: true }).catch(errToast); m.close(); renderNetwork(); }, { variant: 'light' }),
        H('span', { class: 'grow' }), btn('Speichern', save2, { variant: 'solid', color: 'primary' })],
    });
  }

  async function netPlan() {
    const r = await api('GET', '/api/sys/discovery');
    // Offer every /24 that is a configured subnet or contains discovered devices.
    const opts = new Map();
    for (const s of r.config.subnets) if (Number(s.cidr.split('/')[1]) >= 22) opts.set(s.cidr, `${s.cidr} ${s.name ? `(${s.name})` : ''}`);
    for (const dv of r.devices) { const c24 = `${dv.ip.split('.').slice(0, 3).join('.')}.0/24`; if (!opts.has(c24)) opts.set(c24, `${c24}`); }
    const conf = new Set(r.config.subnets.map((x) => x.cidr));
    const list = [...opts.entries()].sort((a, b) => (conf.has(b[0]) - conf.has(a[0])) || a[0].localeCompare(b[0], 'de', { numeric: true }));
    if (!list.length) return H('p', { class: 'sys-muted' }, 'Noch keine Subnetze/Geräte – erst scannen.');
    if (!planCidr || !opts.has(planCidr)) planCidr = list[0][0];
    const sel = select('cidr', list, planCidr);
    const grid = H('div', { class: 'sys-ipgrid' }); const info = H('span', { class: 'sys-muted small' });
    const load2 = async () => {
      const pl = await api('GET', `/api/sys/net/plan?cidr=${encodeURIComponent(planCidr)}`);
      const base = planCidr.split('/')[0].split('.').slice(0, 3).join('.');
      info.textContent = `${pl.used} belegt · ${pl.size - pl.used - 2} frei · ${pl.size} Adressen`;
      const devs = Object.fromEntries(r.devices.map((dv) => [dv.key, dv]));
      put(grid, pl.cells.map((c, i) => H('button', { type: 'button', class: `sys-ip ${c.s}`, title: c.ip ? `${c.ip}${c.name ? ` · ${c.name}` : ''}` : `${base}.${i % 256} frei`, onclick: c.key ? () => openDevice(devs[c.key]) : null }, String(i % 256))));
    };
    sel.addEventListener('change', () => { planCidr = sel.value; load2(); });
    await load2();
    return card('IP-Plan', [H('div', { class: 'sys-toolbar' }, sel, info, H('span', { class: 'grow' }),
      H('span', { class: 'sys-legend' }, [['agent', 'Agent'], ['online', 'online'], ['offline', 'offline'], ['free', 'frei']].map(([k, l]) => H('span', null, H('i', { class: `sys-ip ${k}` }), l)))), grid]);
  }

  async function netTools() {
    const agents = (await loadInv()).agents.filter((a) => a.online);
    const out = H('pre', { class: 'sys-out tall' }, 'Wähle ein Werkzeug und ein Ziel.');
    const portIn = input('port', { type: 'number', value: 443, placeholder: 'Port' });
    const portField = field('Port', portIn);
    const toolSel = select('tool', [['ping', 'Ping'], ['trace', 'Traceroute'], ['dns', 'DNS-Abfrage'], ['rdns', 'Reverse-DNS'], ['port', 'Port-Test'], ['http', 'HTTP(S)-Test'], ['mtu', 'MTU-Test'], ['whois', 'Whois']], 'ping');
    const fromSel = select('from', [['local', 'Dieser Server'], ...agents.map((a) => [a.id, a.hostname])], 'local');
    const f = H('form', { class: 'sys-grid sys-toolform' }, field('Werkzeug', toolSel), field('Ziel', input('target', { required: true, placeholder: 'IP, Hostname oder URL' })), portField, field('Ausführen auf', fromSel),
      H('div', { class: 'sys-actions sys-toolgo' }, btn('Start', null, { type: 'submit', variant: 'solid', color: 'primary', icon: 'send' })));
    const sync = () => { portField.hidden = toolSel.value !== 'port'; };
    toolSel.addEventListener('change', sync); sync();
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); out.textContent = '… läuft';
      try { const r = await api('POST', '/api/sys/net/tool', Object.fromEntries(new FormData(f))); out.textContent = r.output; } catch (err) { out.textContent = err.message; }
    });
    return [card('Netzwerk-Werkzeuge', [f, out])];
  }

  // ---------- Netzwerk › Scans ----------
  async function netScans() {
    const r = await api('GET', '/api/sys/scans');
    const disc = await api('GET', '/api/sys/discovery').catch(() => ({ devices: [] }));
    const box = H('div', { class: 'sys-pane' });
    let profile = localStorage.getItem('cw.scanProfile') || 'quick';
    const dl = H('datalist', { id: 'scanTargets' }, [...r.subnets.map((s) => s.cidr), ...disc.devices.map((d) => d.ip)].map((v) => H('option', { value: v })));
    const target = input('target', { value: localStorage.getItem('cw.scanTarget') || r.subnets[0]?.cidr || '', placeholder: '192.168.1.0/24 oder 192.168.1.100' });
    target.setAttribute('list', 'scanTargets');
    const cards = H('div', { class: 'sys-os sys-scanprofiles' }, Object.entries(r.profiles).map(([k, p]) => H('button', { type: 'button', class: `sys-os-card${k === profile ? ' sel' : ''}`, onclick: (e) => { profile = k; localStorage.setItem('cw.scanProfile', k); for (const c of cards.children) c.classList.toggle('sel', c === e.currentTarget); } }, H('b', null, p.name), H('span', { class: 'sys-muted small' }, p.desc))));
    const startScan = async () => {
      localStorage.setItem('cw.scanTarget', target.value.trim());
      try { const s = await api('POST', '/api/sys/scans', { target: target.value.trim(), profile }); toast(`${s.name} auf ${s.target} gestartet`, 'success'); renderNetwork(); } catch (e) { errToast(e); }
    };
    const runningList = r.scans.filter((s) => s.state === 'running');
    const stateChip = (s) => chip(s.state === 'done' ? 'fertig' : s.state === 'running' ? `${s.progress} %` : s.state === 'cancelled' ? 'abgebrochen' : 'Fehler', s.state === 'done' ? 'success' : s.state === 'running' ? 'primary' : s.state === 'cancelled' ? 'default' : 'danger');
    put(box,
      card('Neuer Scan', [
        H('div', { class: 'sys-row' }, H('div', { class: 'grow' }, target, dl), btn('Scan starten', startScan, { icon: 'eye', variant: 'solid', color: 'primary' })),
        cards,
        H('p', { class: 'sys-muted small' }, 'Läuft mit nmap von diesem Server aus. Nur eigene Netze und Geräte scannen. Ergebnisse fließen automatisch in die Geräteliste; der Vergleich zum letzten Scan desselben Ziels zeigt neu geöffnete Ports.')]),
      runningList.length ? card('Läuft gerade', H('div', { class: 'sys-disks' }, runningList.map((s) => H('div', null,
        H('div', { class: 'sys-disk-row' }, H('span', null, H('b', null, s.name), ` · ${s.target}`), H('span', { class: 'sys-muted small' }, `${s.phase || ''} · ${s.progress} % `, btn('Abbrechen', async () => { await api('POST', `/api/sys/scans/${s.id}/cancel`).catch(errToast); renderNetwork(); }, { variant: 'light', color: 'danger' }))),
        H('div', { class: 'sys-bar', 'data-color': 'primary' }, H('i', { style: `width:${s.progress}%` })))))) : null,
      card(`Verlauf (${r.scans.length})`, table(['Zeit', 'Ziel', 'Profil', 'Status', 'Hosts', 'Offene Ports', 'Auffällig', 'Änderung'], r.scans.map((s) => H('tr', { class: s.state === 'running' ? '' : 'link', onclick: s.state === 'running' ? null : () => openScan(s.id) },
        H('td', { class: 'small' }, fmtTime(s.started)), H('td', { class: 'mono' }, H('b', null, s.target)), H('td', null, s.name), H('td', null, stateChip(s)),
        H('td', null, s.hosts ?? '–'), H('td', null, s.ports ?? '–'), H('td', null, s.risks?.length ? chip(String(s.risks.length), 'danger') : s.state === 'done' ? chip('0', 'success') : '–'),
        H('td', { class: 'small' }, s.diff ? [s.diff.opened.length ? chip(`+${s.diff.opened.length} Ports`, 'warning') : null, s.diff.closed.length ? chip(`−${s.diff.closed.length} Ports`) : null, s.diff.newHosts.length ? chip(`+${s.diff.newHosts.length} Hosts`, 'primary') : null, !s.diff.opened.length && !s.diff.closed.length && !s.diff.newHosts.length ? 'unverändert' : null] : s.state === 'done' ? 'erster Scan' : '–'))),
      { hover: true, empty: 'Noch keine Scans' })));
    if (runningList.length) setTimeout(() => { if (tab === 'network' && netSub === 'scans' && !root.hidden && document.body.contains(box)) renderNetwork(); }, 2500);
    return box;
  }

  async function openScan(id) {
    let s; try { s = await api('GET', `/api/sys/scans/${id}`); } catch (e) { return errToast(e); }
    const res = s.result || { hosts: [] };
    const risky = new Set((s.risks || []).map((x) => `${x.ip}:${x.port}`));
    const opened = new Set(s.diff?.opened || []);
    const body = [
      H('div', { class: 'sys-agent-head' }, chip(s.name, 'primary'), chip(s.target), chip(`${res.hosts.length} Hosts`), chip(`${res.hosts.reduce((n, h) => n + h.ports.length, 0)} offene Ports`), s.finished ? chip(`${Math.round((s.finished - s.started) / 1000)} s`) : null, s.risks?.length ? chip(`${s.risks.length} auffällig`, 'danger') : null),
      s.error ? H('div', { class: 'ck-alert', 'data-color': 'danger', 'data-variant': 'flat' }, H('div', { class: 'ck-alert__desc' }, s.error)) : null,
      s.risks?.length ? card('Auffällige Dienste', H('ul', { class: 'sys-mini' }, s.risks.map((x) => H('li', null, chip('!', 'danger'), H('code', null, `${x.ip}:${x.port}/${x.proto}`), H('span', null, x.why))))) : null,
      s.diff && (s.diff.opened.length || s.diff.closed.length || s.diff.newHosts.length || s.diff.goneHosts.length) ? card('Seit dem letzten Scan', kv([['Neue Hosts', s.diff.newHosts.join(', ')], ['Verschwundene Hosts', s.diff.goneHosts.join(', ')], ['Neu offen', s.diff.opened.join(', ')], ['Geschlossen', s.diff.closed.join(', ')]])) : null,
      ...res.hosts.map((hh) => card(H('span', { class: 'sys-name' }, H('span', { class: 'sys-dot on' }), H('span', { class: 'mono' }, hh.ip), hh.hostname ? H('span', { class: 'sys-muted small' }, ` ${hh.hostname}`) : null, hh.vendor ? H('span', { class: 'sys-muted small' }, ` · ${hh.vendor}`) : null),
        [hh.os ? H('p', { class: 'small' }, `OS: ${hh.os}`) : null,
          hh.ports.length ? table(['Port', 'Dienst', 'Version', ''], hh.ports.map((p) => H('tr', null, H('td', { class: 'mono' }, H('b', null, `${p.port}/${p.proto}`)), H('td', null, p.service || '–'), H('td', { class: 'small' }, p.product || '–'),
            H('td', null, risky.has(`${hh.ip}:${p.port}`) ? chip('auffällig', 'danger') : null, opened.has(`${hh.ip}:${p.proto}/${p.port}`) ? chip('neu', 'warning') : null,
              p.scripts?.length ? H('details', null, H('summary', { class: 'small sys-muted' }, `${p.scripts.length} Skript(e)`), p.scripts.map((sc) => H('pre', { class: 'sys-out' }, `${sc.id}\n${sc.output}`))) : null)))) : H('p', { class: 'sys-muted small' }, s.profile === 'ping' ? `antwortet${hh.latency ? ` · ${hh.latency.toFixed(2)} ms` : ''}` : 'keine offenen Ports')])),
    ];
    const m = modal(`Scan ${s.target} · ${fmtTime(s.started)}`, body, {
      wide: true,
      actions: [btn('Löschen', async () => { await api('DELETE', `/api/sys/scans/${id}`).catch(errToast); m.close(); renderNetwork(); }, { icon: 'trash', variant: 'light', color: 'danger' }), H('span', { class: 'grow' }),
        btn('Erneut scannen', async () => { try { await api('POST', '/api/sys/scans', { target: s.target, profile: s.profile }); m.close(); netSub = 'scans'; renderNetwork(); } catch (e) { errToast(e); } }, { icon: 'eye', variant: 'solid', color: 'primary' })],
    });
  }

  // ---------- Netzwerk › Infos (NETWATCH) ----------
  const hash = (s) => { let x = 2166136261; for (const c of String(s)) { x ^= c.charCodeAt(0); x = Math.imul(x, 16777619); } return (x >>> 0) / 4294967295; };
  async function netWatch() {
    const [disc, info, sc] = await Promise.all([api('GET', '/api/sys/discovery'), getNet().catch(() => null), api('GET', '/api/sys/scans').catch(() => ({ scans: [] }))]);
    const devs = disc.devices.filter((d) => !d.ignored);
    const subnets = disc.config.subnets.filter((s) => s.enabled).map((s) => s.cidr).slice(0, 4);
    const inSub = (ip, c) => { const [base, bits] = c.split('/'); const n = (v) => v.split('.').reduce((a, b) => a * 256 + Number(b), 0); const m = bits === '0' ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0; return ((n(ip) & m) >>> 0) === ((n(base) & m) >>> 0); };
    const online = devs.filter((d) => d.online);
    const unknown = devs.filter((d) => !d.agentId && !d.label && !d.type);
    const lastScans = sc.scans.filter((s) => s.state === 'done');
    const risks = lastScans.slice(0, 10).flatMap((s) => s.risks || []);
    const riskSet = [...new Map(risks.map((x) => [`${x.ip}:${x.port}`, x])).values()];
    const openPorts = devs.reduce((n, d) => n + (d.ports?.length || 0), 0);
    const wan = info?.latency?.find((l) => l.host === '1.1.1.1');
    const peers = info?.tailscale?.peers || [];
    const level = riskSet.length > 5 || unknown.length > 15 ? 2 : riskSet.length || unknown.length > 5 ? 3 : 5;

    // radar
    const W = 340; const C = W / 2; const R = C - 14;
    const ns = 'http://www.w3.org/2000/svg';
    const S = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
    const svg = S('svg', { viewBox: `0 0 ${W} ${W}`, class: 'hx-radar-svg' });
    const rings = Math.max(subnets.length, 1);
    for (let i = 1; i <= 4; i++) svg.append(S('circle', { cx: C, cy: C, r: (R * i) / 4, class: 'hx-ring' }));
    for (let a = 0; a < 360; a += 30) { const rad = (a - 90) * Math.PI / 180; svg.append(S('line', { x1: C, y1: C, x2: C + R * Math.cos(rad), y2: C + R * Math.sin(rad), class: 'hx-spoke' })); }
    subnets.forEach((c, i) => { const t = S('text', { x: C + 4, y: C - (R * (i + 1)) / rings + 11, class: 'hx-ringlabel' }); t.textContent = c; svg.append(t); });
    const tip = H('div', { class: 'hx-target' }, '> Ziel wählen …');
    const PERIOD = 4;
    for (const d of devs) {
      let ring = subnets.findIndex((c) => inSub(d.ip, c)); if (ring < 0) ring = rings - 1;
      const ang = hash(d.mac || d.ip) * 360;
      const r0 = (R * ring) / rings; const r1 = (R * (ring + 1)) / rings;
      const rr = r0 + (r1 - r0) * (0.25 + 0.6 * hash(`${d.ip}r`));
      const rad = (ang - 90) * Math.PI / 180;
      const x = C + rr * Math.cos(rad); const y = C + rr * Math.sin(rad);
      const cls = d.agentId ? 'agent' : !d.online ? 'off' : riskSet.some((k) => k.ip === d.ip) ? 'risk' : unknown.includes(d) ? 'unk' : 'on';
      const g = S('g', { class: `hx-blip ${cls}`, style: `animation-delay:${((ang / 360) * PERIOD).toFixed(2)}s` });
      g.append(S('circle', { cx: x, cy: y, r: d.agentId ? 4.2 : 3.2 }), S('circle', { cx: x, cy: y, r: 9, class: 'hx-halo' }));
      const name = d.label || d.agentName || d.hostname || d.vendor || 'unbekannt';
      g.addEventListener('pointerenter', () => { tip.textContent = `> ZIEL ${d.ip} // ${name} // ${d.mac || 'keine MAC'} // ${d.ports?.length ? `${d.ports.length} PORTS OFFEN` : 'PORTS ?'} // ${d.online ? 'AKTIV' : 'STILL'}`; });
      g.addEventListener('click', () => openDevice(d));
      svg.append(g);
    }
    svg.append(S('circle', { cx: C, cy: C, r: 3, class: 'hx-core' }));

    const stat = (label, val, cls = '') => H('div', { class: `hx-stat ${cls}` }, H('span', null, label), H('b', null, String(val)));
    const liveBox = H('div', { class: 'hx-live' });
    const logBox = H('div', { class: 'hx-log' });
    const clock = H('span', { class: 'hx-clock' });
    const root2 = H('div', { class: 'hx' },
      H('div', { class: 'hx-top' }, H('span', { class: 'hx-brand' }, '▲ NETWATCH'), H('span', null, `// KNOTEN ${info?.hostname || ''}`), H('span', null, `// UPLINK ${info?.publicIp?.ip || '?'}`), H('span', { class: 'grow' }), clock, H('span', { class: 'hx-cursor' }, '█')),
      H('div', { class: 'hx-grid' },
        H('section', { class: 'hx-panel hx-radar' }, H('h4', null, 'RADAR · ', H('span', null, `${devs.length} SIGNATUREN`)), H('div', { class: 'hx-scope' }, svg, H('div', { class: 'hx-sweep' })), tip,
          H('div', { class: 'hx-legend' }, [['agent', 'AGENT'], ['on', 'AKTIV'], ['unk', 'UNBEKANNT'], ['risk', 'RISIKO'], ['off', 'STILL']].map(([k, l]) => H('span', null, H('i', { class: `hx-dotk ${k}` }), l)))),
        H('section', { class: 'hx-panel hx-side' },
          H('h4', null, 'STATUS'),
          H('div', { class: 'hx-stats' }, stat('HOSTS AKTIV', `${online.length}/${devs.length}`), stat('UNBEKANNT', unknown.length, unknown.length ? 'warn' : ''), stat('PORTS OFFEN', openPorts), stat('RISIKEN', riskSet.length, riskSet.length ? 'bad' : ''),
            stat('TAILNET', `${peers.filter((p) => p.online).length}/${peers.length}`), stat('WAN-PING', wan?.ok ? `${wan.avg.toFixed(1)}ms` : 'OFFLINE', wan?.ok ? '' : 'bad')),
          H('div', { class: `hx-defcon l${level}` }, H('span', null, 'DEFCON'), H('b', null, String(level)), H('small', null, level === 5 ? 'Alles ruhig im Netz.' : level === 3 ? 'Unbekannte Geräte oder auffällige Dienste.' : 'Viele Unbekannte/Risiken – Scans prüfen!')),
          H('h4', null, 'DATENSTROM'), liveBox)),
      H('section', { class: 'hx-panel' }, H('h4', null, 'ÜBERTRAGUNGSPROTOKOLL'), logBox),
      riskSet.length ? H('section', { class: 'hx-panel' }, H('h4', null, 'BEDROHUNGSMATRIX'), H('div', { class: 'hx-threats' }, riskSet.map((x) => H('div', { class: 'hx-threat' }, H('b', null, `${x.ip}:${x.port}`), H('span', null, x.why))))) : null);

    // event log from real data, newest last
    const events = [
      ...devs.map((d) => [d.firstSeen, `NEUE SIGNATUR ${d.ip.padEnd(15)} ${d.vendor || d.hostname || ''}`, 'c']),
      ...lastScans.slice(0, 15).map((s) => [s.finished || s.started, `SCAN ${s.name.toUpperCase()} ${s.target} → ${s.hosts ?? 0} HOSTS / ${s.ports ?? 0} PORTS`, 'g']),
      ...riskSet.map((x) => [Date.now() - 1, `WARNUNG ${x.ip}:${x.port} ${x.why}`, 'r']),
    ].sort((a, b) => a[0] - b[0]).slice(-14);
    const ts = (t) => new Date(t).toLocaleTimeString('de-DE');
    const logLine = (t, txt, cls) => { logBox.append(H('div', { class: `hx-line ${cls || ''}` }, H('span', { class: 'hx-ts' }, `[${ts(t)}]`), ` ${txt}`)); while (logBox.children.length > 40) logBox.firstChild.remove(); logBox.scrollTop = logBox.scrollHeight; };
    for (const [t, txt, cls] of events) logLine(t, txt, cls);
    logLine(Date.now(), `VERBINDUNG HERGESTELLT · ${subnets.join(' · ')} · ÜBERWACHUNG AKTIV`, 'g');

    // live throughput
    const hist = {}; let prev = null; let ticks = 0;
    const spark = (vals) => {
      const w = 160; const hgt = 26; const max = Math.max(1, ...vals);
      const pts = vals.map((v, i) => `${((i / Math.max(1, vals.length - 1)) * w).toFixed(1)},${(hgt - (v / max) * (hgt - 2) - 1).toFixed(1)}`).join(' ');
      const s = S('svg', { viewBox: `0 0 ${w} ${hgt}`, class: 'hx-spark', preserveAspectRatio: 'none' }); s.append(S('polyline', { points: pts })); return s;
    };
    const rate = (b) => (b > 1048576 ? `${(b / 1048576).toFixed(2)} MB/s` : `${(b / 1024).toFixed(1)} KB/s`);
    const bars = (b, max) => { const n = Math.round((Math.min(b, max) / max) * 14); return `${'▮'.repeat(n)}${'▯'.repeat(14 - n)}`; };
    const tick = async () => {
      if (!document.body.contains(root2)) return;
      clock.textContent = new Date().toLocaleTimeString('de-DE');
      let l; try { l = await api('GET', '/api/sys/net/live'); } catch { setTimeout(tick, 3000); return; }
      if (prev) {
        const dt = (l.t - prev.t) / 1000;
        const rows = [];
        for (const [n, v] of Object.entries(l.ifs)) {
          const p0 = prev.ifs[n]; if (!p0) continue;
          const rx = Math.max(0, (v.rx - p0.rx) / dt); const tx = Math.max(0, (v.tx - p0.tx) / dt);
          const hh = hist[n] || (hist[n] = { rx: [], tx: [] }); hh.rx.push(rx); hh.tx.push(tx); if (hh.rx.length > 40) { hh.rx.shift(); hh.tx.shift(); }
          if (/^(docker|br-)/.test(n) && !hh.rx.some((x) => x > 0)) continue;
          const peak = Math.max(10240, ...hh.rx, ...hh.tx);
          rows.push(H('div', { class: 'hx-if' }, H('div', { class: 'hx-ifname' }, n),
            H('div', { class: 'hx-ifrow rx' }, H('span', null, '↓ RX'), H('code', null, bars(rx, peak)), H('b', null, rate(rx)), spark(hh.rx)),
            H('div', { class: 'hx-ifrow tx' }, H('span', null, '↑ TX'), H('code', null, bars(tx, peak)), H('b', null, rate(tx)), spark(hh.tx))));
        }
        put(liveBox, rows, H('div', { class: 'hx-foot' }, `TCP ${l.tcp} · AKTIV ${l.established}${l.conntrack ? ` · CONNTRACK ${l.conntrack}` : ''} · LAST ${l.load[0].toFixed(2)}`));
        ticks++;
        if (ticks % 8 === 0) {
          const total = Object.values(hist).reduce((s, x) => s + (x.rx.at(-1) || 0) + (x.tx.at(-1) || 0), 0);
          logLine(Date.now(), `TELEMETRIE ${rate(total).padStart(11)} · ${l.established} SITZUNGEN · LAST ${l.load[0].toFixed(2)}`, '');
        }
      }
      prev = l;
      if (tab === 'network' && netSub === 'infos' && !root.hidden) setTimeout(tick, 1500);
    };
    setTimeout(tick, 200);
    return root2;
  }

  // ---------- VMs (Proxmox) ----------
  async function renderVms() {
    const p = panes.vms;
    const cfg = await api('GET', '/api/sys/pve/config');
    if (!cfg.hasSecret) {
      put(p, H('div', { class: 'ck-empty sys-empty', 'data-variant': 'card' }, H('h3', { class: 'ck-empty__title' }, 'Proxmox verbinden'),
        H('p', { class: 'ck-empty__desc' }, 'Trage unter Einstellungen die Proxmox-URL und einen API-Token ein. Danach kannst du VMs sehen, steuern und per One-Click neue Linux-VMs anlegen.'),
        H('div', { class: 'ck-empty__actions' }, btn('Zu den Einstellungen', () => document.querySelector('[data-view="settings"]')?.click(), { variant: 'solid', color: 'primary' }))));
      return;
    }
    put(p, H('p', { class: 'sys-muted' }, 'Lade Proxmox …'));
    let o; let d;
    try { [o, d] = await Promise.all([api('GET', '/api/sys/pve/overview?force=1'), loadInv()]); } catch (e) { put(p, H('div', { class: 'ck-alert', 'data-color': 'danger', 'data-variant': 'flat' }, H('div', { class: 'ck-alert__title' }, 'Proxmox nicht erreichbar'), H('div', { class: 'ck-alert__desc' }, e.message))); return; }
    const agentFor = (v) => d.agents.find((a) => a.placement && a.placement.node === v.node && String(a.placement.vmid) === String(v.vmid));
    const tasks = await api('GET', '/api/sys/pve/tasks').catch(() => ({ tasks: [] }));
    const act = async (v, action) => {
      const names = { start: 'starten', shutdown: 'herunterfahren', stop: 'hart ausschalten', reboot: 'neu starten' };
      if (action !== 'start' && !await confirmBox(`${v.name || v.vmid} ${names[action]}?`, names[action][0].toUpperCase() + names[action].slice(1), action === 'stop' ? 'danger' : 'primary')) return;
      try { await api('POST', `/api/sys/pve/vm/${v.node}/${v.type}/${v.vmid}/${action}`); toast('Ausgelöst', 'success'); setTimeout(renderVms, 2500); } catch (e) { errToast(e); }
    };
    const del = async (v) => {
      const n = await promptBox(`VM ${v.vmid} löschen`, `Zum Bestätigen den Namen „${v.name}“ eintippen. Die VM und ihre Disks werden endgültig gelöscht.`);
      if (n === null) return;
      if (n !== v.name) return toast('Name stimmt nicht', 'danger');
      toast('Wird gelöscht …');
      api('DELETE', `/api/sys/pve/vm/${v.node}/${v.type}/${v.vmid}`).then(() => { toast('Gelöscht', 'success'); renderVms(); }, errToast);
    };
    put(p, 
      H('div', { class: 'sys-toolbar' }, H('h3', { class: 'grow' }, 'Proxmox'), btn('Neu laden', renderVms, { icon: 'eye' }), btn('Neue VM', () => installer(o), { icon: 'plus', variant: 'solid', color: 'primary' })),
      tasks.tasks.length ? card('Installationen', H('ul', { class: 'sys-list' }, tasks.tasks.map((t) => H('li', { onclick: () => showTask(t.id) }, chip(t.state === 'done' ? 'fertig' : t.state === 'failed' ? 'Fehler' : 'läuft', t.state === 'done' ? 'success' : t.state === 'failed' ? 'danger' : 'primary'), H('b', null, t.name), H('span', { class: 'sys-muted' }, `${t.node}${t.vmid ? ` · ${t.vmid}` : ''}${t.ip ? ` · ${t.ip}` : ''} · ${fmtTime(t.started)}`))))) : null,
      ...o.nodes.sort((a, b) => a.node.localeCompare(b.node)).map((n) => {
        const vms = o.vms.filter((v) => v.node === n.node).sort((a, b) => a.vmid - b.vmid);
        return card(H('span', { class: 'sys-name' }, dot(n.status === 'online'), n.node, H('span', { class: 'sys-muted small' }, ` CPU ${((n.cpu || 0) * 100).toFixed(0)} % · RAM ${fmtB(n.mem)} / ${fmtB(n.maxmem)} · ${fmtUp(n.uptime)}`)),
          table(['', 'ID', 'Name', 'CPU', 'RAM', 'Laufzeit', 'Agent', ''], vms.map((v) => {
            const a = agentFor(v); const run = v.status === 'running';
            return H('tr', { class: 'link', onclick: () => openVm(v, a) }, H('td', null, H('span', { class: `sys-dot ${run ? 'on' : 'off'}`, title: v.status })), H('td', { class: 'mono' }, v.vmid),
              H('td', null, H('b', null, v.name || '–'), H('div', { class: 'sys-muted small' }, `${v.type === 'lxc' ? 'Container' : 'VM'}${v.tags ? ` · ${v.tags}` : ''}`)),
              H('td', null, run ? `${((v.cpu || 0) * 100).toFixed(0)} % / ${v.maxcpu}` : v.maxcpu), H('td', null, run ? [bar((v.mem / v.maxmem) * 100), H('span', { class: 'sys-muted small' }, fmtB(v.maxmem))] : fmtB(v.maxmem)),
              H('td', { class: 'small' }, run ? fmtUp(v.uptime) : '–'), H('td', null, a ? H('button', { class: 'ck-chip sys-chipbtn', 'data-color': a.online ? 'success' : 'danger', 'data-variant': 'flat', 'data-size': 'sm', onclick: (e) => { e.stopPropagation(); openAgent(a.id); } }, H('span', { class: 'ck-chip__content' }, a.hostname)) : H('span', { class: 'sys-muted small' }, '–')),
              H('td', { class: 'sys-vm-actions', onclick: (e) => e.stopPropagation() }, run ? [btn('', () => act(v, 'shutdown'), { icon: 'stop', iconOnly: true, title: 'Herunterfahren', variant: 'light' }), btn('', () => act(v, 'reboot'), { icon: 'bolt', iconOnly: true, title: 'Neu starten', variant: 'light' }), btn('', () => act(v, 'stop'), { icon: 'x', iconOnly: true, title: 'Hart ausschalten', variant: 'light', color: 'danger' })]
                : [btn('', () => act(v, 'start'), { icon: 'send', iconOnly: true, title: 'Starten', variant: 'light', color: 'success' }), btn('', () => del(v), { icon: 'trash', iconOnly: true, title: 'Löschen', variant: 'light', color: 'danger' })]));
          }), { empty: 'Keine Gäste' }));
      }));
  }

  async function openVm(v, agentRef) {
    let d; try { d = await api('GET', `/api/sys/pve/vm/${v.node}/${v.type}/${v.vmid}`); } catch (e) { return errToast(e); }
    const c = d.config; const st = d.status; const run = st.status === 'running';
    const disks = Object.entries(c).filter(([k, val]) => /^(scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp)\d*$/.test(k) && !/media=cdrom|cloudinit/.test(val)).map(([k, val]) => [k, val]);
    const nets = Object.entries(c).filter(([k]) => /^net\d+$/.test(k));
    const reload = () => { m.close(); openVm(v, agentRef); };
    const snapAct = async (action, name) => {
      const labels = { rollback: 'Zurücksetzen', delete: 'Löschen' };
      if (action !== 'create' && !await confirmBox(`Snapshot „${name}“ ${action === 'rollback' ? `wiederherstellen? Der aktuelle Zustand von ${v.name} geht verloren.` : 'löschen?'}`, labels[action], 'danger')) return;
      toast('Läuft …');
      try { await api('POST', `/api/sys/pve/snapshot/${v.node}/${v.type}/${v.vmid}`, { action, name, description: action === 'create' ? `NovaClaude ${new Date().toLocaleString('de-DE')}` : undefined }); toast('Erledigt', 'success'); reload(); } catch (e) { errToast(e); }
    };
    const m = modal(`${v.name || v.vmid} · ${v.type === 'lxc' ? 'CT' : 'VM'} ${v.vmid}`, [
      H('div', { class: 'sys-agent-head' }, dot(run), chip(st.status, run ? 'success' : 'danger'), chip(v.node, 'secondary'), st.agent ? chip('Gastagent', 'success') : v.type === 'qemu' ? chip('kein Gastagent') : null, c.tags ? c.tags.split(/[;,]/).map((t) => chip(t, 'primary')) : null,
        agentRef ? H('button', { class: 'ck-chip sys-chipbtn', 'data-color': 'success', 'data-variant': 'flat', 'data-size': 'sm', onclick: () => { m.close(); openAgent(agentRef.id); } }, H('span', { class: 'ck-chip__content' }, `Agent ${agentRef.hostname}`)) : null),
      H('div', { class: 'sys-cols' },
        card('Konfiguration', kv([['CPU', `${c.cores || 1} Kerne${c.sockets > 1 ? ` × ${c.sockets} Sockel` : ''}${c.cpu ? ` · ${c.cpu}` : ''}`], ['RAM', `${fmtB((c.memory || 0) * 1048576)}${c.balloon ? ` (Ballon min. ${fmtB(c.balloon * 1048576)})` : ''}`],
          ['Betriebssystem', d.osinfo ? `${d.osinfo['pretty-name'] || d.osinfo.name} · ${d.osinfo['kernel-release'] || ''}` : c.ostype], ['BIOS / Maschine', [c.bios, c.machine].filter(Boolean).join(' · ')], ['Autostart', c.onboot ? 'ja' : 'nein'],
          ['Laufzeit', run ? fmtUp(st.uptime) : '–'], ['CPU-Last', run ? `${((st.cpu || 0) * 100).toFixed(1)} %` : '–'], ['RAM belegt', run ? `${fmtB(st.mem)} von ${fmtB(st.maxmem)}` : '–'],
          ['Netz I/O', run ? `↓ ${fmtB(st.netin)} ↑ ${fmtB(st.netout)}` : '–'], ['Disk I/O', run ? `gelesen ${fmtB(st.diskread)} · geschrieben ${fmtB(st.diskwrite)}` : '–'], ['Beschreibung', c.description]])),
        H('div', { class: 'sys-stack' },
          card('Laufwerke', table(['Gerät', 'Volume'], disks.map(([k, val]) => H('tr', null, H('td', null, H('b', null, k)), H('td', { class: 'mono small' }, val))))),
          card('Netzwerk', [table(['NIC', 'Konfiguration'], nets.map(([k, val]) => H('tr', null, H('td', null, H('b', null, k)), H('td', { class: 'mono small' }, val)))),
            d.ifaces.length ? table(['Schnittstelle (Gast)', 'MAC', 'Adressen'], d.ifaces.map((i) => H('tr', null, H('td', null, i.name), H('td', { class: 'mono small' }, i.mac || '–'), H('td', { class: 'mono small' }, i.ips.join(', ') || '–')))) : H('p', { class: 'sys-muted small' }, run ? 'IP-Adressen nur mit QEMU-Gastagent sichtbar.' : 'VM läuft nicht.')]))),
      card(`Snapshots (${d.snapshots.length})`, [table(['Name', 'Erstellt', 'Beschreibung', ''], d.snapshots.map((s2) => H('tr', null, H('td', null, H('b', null, s2.name)), H('td', { class: 'small' }, s2.snaptime ? fmtTime(s2.snaptime * 1000) : '–'), H('td', { class: 'small sys-muted' }, s2.description || '–'),
        H('td', { class: 'sys-vm-actions' }, btn('Zurücksetzen', () => snapAct('rollback', s2.name), { variant: 'light', color: 'warning' }), btn('', () => snapAct('delete', s2.name), { icon: 'trash', iconOnly: true, title: 'Löschen', variant: 'light', color: 'danger' })))), { empty: 'Keine Snapshots' }),
        H('div', { class: 'sys-actions' }, btn('Snapshot erstellen', async () => { const n = await promptBox('Snapshot erstellen', 'Name', `ch-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`); if (n) snapAct('create', n); }, { icon: 'plus', color: 'primary' }))]),
    ], {
      wide: true,
      actions: [H('a', { class: 'ck-btn', 'data-variant': 'light', 'data-size': 'sm', href: d.webUrl, target: '_blank', rel: 'noopener' }, 'In Proxmox öffnen'), H('span', { class: 'grow' }),
        run ? [btn('Herunterfahren', () => { m.close(); vmQuick(v, 'shutdown'); }, { icon: 'stop' }), btn('Neustart', () => { m.close(); vmQuick(v, 'reboot'); }, { icon: 'bolt' })] : btn('Starten', () => { m.close(); vmQuick(v, 'start'); }, { icon: 'send', variant: 'solid', color: 'success' })],
    });
  }
  async function vmQuick(v, action) {
    if (action !== 'start' && !await confirmBox(`${v.name}: ${action === 'shutdown' ? 'herunterfahren' : 'neu starten'}?`, 'OK', 'primary')) return;
    try { await api('POST', `/api/sys/pve/vm/${v.node}/${v.type}/${v.vmid}/${action}`); toast('Ausgelöst', 'success'); setTimeout(renderVms, 2500); } catch (e) { errToast(e); }
  }

  async function installer(o) {
    const cat = await api('GET', '/api/sys/pve/catalog');
    const df = cat.defaults || {};
    const f = H('form', { class: 'sys-form' });
    const nodes = o.nodes.filter((n) => n.status === 'online').map((n) => n.node);
    const nodeSel = select('node', nodes.map((n) => [n, n]), df.node && nodes.includes(df.node) ? df.node : nodes[0]);
    const stSel = select('storage', []); const impSel = select('importStorage', []); const brSel = select('bridge', []);
    const impFix = H('div', { class: 'ck-alert', 'data-color': 'warning', 'data-variant': 'flat', hidden: true }, H('div', { class: 'ck-alert__desc' }, 'Auf diesem Speicher sind die Inhaltstypen „Import“ (Cloud-Abbilder) und „Snippets“ (cloud-init) nicht aktiv. ',
      btn('Jetzt aktivieren', async () => { if (!await confirmBox(`Auf Speicher „${impSel.value}“ die Inhaltstypen Import und Snippets hinzufügen? Das ändert die Proxmox-Speicherkonfiguration (cluster-weit).`, 'Aktivieren', 'primary')) return; try { await api('POST', `/api/sys/pve/storage/${encodeURIComponent(impSel.value)}/enable-import`); toast('Aktiviert', 'success'); await loadNode(); } catch (e) { errToast(e); } }, { variant: 'solid', color: 'warning' })));
    const loadNode = async () => {
      try {
        const ni = await api('GET', `/api/sys/pve/nodes/${nodeSel.value}`);
        const fill = (sel, list, pref) => { put(sel, ...list.map((s) => { const op = H('option', { value: s.v }, s.l); if (s.v === pref) op.selected = true; return op; })); };
        fill(stSel, ni.storage.filter((s) => /images/.test(s.content)).map((s) => ({ v: s.storage, l: `${s.storage} (${fmtB(s.avail)} frei)` })), df.storage);
        const imp = ni.storage.filter((s) => /import/.test(s.content));
        fill(impSel, (imp.length ? imp : ni.storage.filter((s) => s.type === 'dir')).map((s) => ({ v: s.storage, l: `${s.storage}${/import/.test(s.content) ? '' : ' (Import nicht aktiv!)'}` })), df.importStorage);
        fill(brSel, (ni.bridges.length ? ni.bridges : ['vmbr0']).map((b) => ({ v: b, l: b })), df.bridge);
        impFix.hidden = !/nicht aktiv/.test(impSel.selectedOptions[0]?.textContent || '');
      } catch (e) { errToast(e); }
    };
    nodeSel.addEventListener('change', loadNode);
    impSel.addEventListener('change', () => { impFix.hidden = !/nicht aktiv/.test(impSel.selectedOptions[0]?.textContent || ''); });
    let image = cat.images[0].id; let preset = cat.presets[1];
    const imgCards = H('div', { class: 'sys-os' }, cat.images.map((i) => H('button', { type: 'button', class: `sys-os-card${i.id === image ? ' sel' : ''}`, 'data-id': i.id, onclick: (e) => { image = i.id; for (const c of imgCards.children) c.classList.toggle('sel', c === e.currentTarget); } }, H('b', null, i.name), H('span', { class: 'sys-muted small' }, i.family === 'debian' ? 'Agent automatisch' : 'ohne Agent'))));
    const cores = input('cores', { type: 'number', value: preset.cores, min: 1, max: 128 }); const mem = input('memory', { type: 'number', value: preset.memory, min: 512 }); const disk = input('disk', { type: 'number', value: preset.disk, min: 4 });
    const presetSeg = H('div', { class: 'ck-segmented', 'data-size': 'sm' }, cat.presets.map((pr) => H('button', { type: 'button', class: 'ck-segmented__item', 'data-selected': pr === preset ? '' : null, onclick: (e) => { preset = pr; cores.value = pr.cores; mem.value = pr.memory; disk.value = pr.disk; for (const c of presetSeg.children) c.toggleAttribute('data-selected', c === e.currentTarget); } }, `${pr.name} · ${pr.cores} CPU · ${pr.memory / 1024} GB`)));
    const ipMode = select('ipmode', [['dhcp', 'DHCP'], ['static', 'Statisch']], 'dhcp');
    const staticBox = H('div', { class: 'sys-grid', hidden: true }, field('IP/Präfix', input('ip', { placeholder: '192.168.1.50/24' })), field('Gateway', input('gw', { placeholder: '192.168.1.1' })), field('DNS', input('dns', { placeholder: '192.168.1.1' })));
    ipMode.addEventListener('change', () => { staticBox.hidden = ipMode.value !== 'static'; });
    f.append(
      H('h4', null, 'Betriebssystem'), imgCards,
      H('h4', null, 'Größe'), presetSeg, H('div', { class: 'sys-grid' }, field('CPU-Kerne', cores), field('RAM (MB)', mem), field('Disk (GB)', disk)),
      H('h4', null, 'Allgemein'), H('div', { class: 'sys-grid' }, field('Name (Hostname)', input('name', { required: true, placeholder: 'web01' })), field('Node', nodeSel), field('VM-ID', input('vmid', { type: 'number', placeholder: 'automatisch' })), field('Tags', input('tags', { placeholder: 'web, prod' }))),
      H('div', { class: 'sys-grid' }, field('Disk-Speicher', stSel), field('Abbild-Speicher', impSel, 'braucht Inhaltstyp „Import“ (PVE ≥ 8.2)')), impFix,
      H('h4', null, 'Netzwerk'), H('div', { class: 'sys-grid' }, field('Bridge', brSel), field('VLAN', input('vlan', { type: 'number', placeholder: 'keins' })), field('Adresse', ipMode)), staticBox,
      H('h4', null, 'Zugang'), H('div', { class: 'sys-grid' }, field('Benutzer', input('user', { value: df.user || 'admin', required: true })), field('Passwort', input('password', { type: 'password' }), 'optional, wenn SSH-Schlüssel gesetzt')),
      field('SSH-Schlüssel', H('textarea', { name: 'sshKey', rows: 2, class: 'mono' }, cat.defaultKey || ''), 'öffentlicher Schlüssel, eine Zeile pro Schlüssel'),
      field('Zusätzliche Pakete', input('packages', { placeholder: 'htop vim docker.io' })),
      H('div', { class: 'sys-actions wrap' }, sw('installAgent', 'Systemagent installieren', true), sw('onboot', 'Mit dem Host starten', true)),
    );
    const submit = async () => {
      const fd = Object.fromEntries(new FormData(f));
      const body = { ...fd, image, installAgent: f.installAgent.checked, onboot: f.onboot.checked };
      if (fd.ipmode !== 'static') { body.ip = 'dhcp'; delete body.gw; }
      try { const t = await api('POST', '/api/sys/pve/create', body); m.close(); showTask(t.id); renderVms(); } catch (e) { errToast(e); }
    };
    f.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    const m = modal('Neue Linux-VM', f, { wide: true, actions: [H('span', { class: 'grow sys-muted small' }, 'Cloud-Image + cloud-init, fertig in 1–3 Minuten'), btn('Abbrechen', () => m.close(), { variant: 'light' }), btn('VM anlegen', submit, { variant: 'solid', color: 'primary', icon: 'bolt' })] });
    loadNode();
  }

  function showTask(id) {
    const pre = H('pre', { class: 'sys-out tall' }, '…');
    let stop = false;
    const m = modal('Installation', pre, { wide: true, onclose: () => { stop = true; } });
    const tick = async () => {
      if (stop) return;
      const t = await api('GET', `/api/sys/pve/tasks/${id}`).catch(() => null);
      if (!t) return;
      m.el.querySelector('h3').textContent = `${t.name}${t.vmid ? ` (VM ${t.vmid})` : ''} – ${t.state === 'done' ? 'fertig' : t.state === 'failed' ? 'Fehler' : 'läuft …'}`;
      pre.textContent = t.log.join('\n'); pre.scrollTop = pre.scrollHeight;
      if (t.state === 'running') setTimeout(tick, 2000); else if (tab === 'vms') renderVms();
    };
    tick();
  }

  // ---------- Terminal + SFTP ----------
  const sessions = []; let activeSess = null;
  const termBar = H('div', { class: 'sys-term-tabs' });
  const termBody = H('div', { class: 'sys-term-body' });
  let termBuilt = false;
  async function renderTerminal() {
    const p = panes.terminal;
    if (!termBuilt) { p.append(H('div', { class: 'sys-term-top' }, termBar), termBody); termBuilt = true; }
    renderTermTabs();
    if (!sessions.length) put(termBody, await connectPanel());
    else activeSess?.fit();
  }
  function renderTermTabs() {
    put(termBar, ...sessions.map((s) => H('div', { class: `sys-term-tab${s === activeSess ? ' active' : ''}`, onclick: () => activate(s) }, H('span', { class: `sys-dot ${s.alive ? 'on' : 'off'}` }), H('span', null, s.label),
      H('button', { class: 'x', title: 'Schließen', onclick: (e) => { e.stopPropagation(); closeSession(s); } }, ico('x')))),
    H('button', { class: 'sys-term-tab add', title: 'Neue Verbindung', onclick: async () => { activeSess = null; renderTermTabs(); put(termBody, await connectPanel()); } }, ico('plus')));
  }
  async function connectPanel() {
    const { targets } = await api('GET', '/api/sys/ssh/targets');
    const list = H('div', { class: 'sys-targets' }, targets.filter((t) => t.kind !== 'adhoc').map((t) => H('button', { class: 'sys-target', onclick: () => openSession(t.id, t.name) }, ico(t.kind === 'local' ? 'home' : 'server'), H('b', null, t.name), H('span', { class: 'sys-muted small mono' }, `${t.user}@${t.host}${t.port && t.port !== 22 ? `:${t.port}` : ''}`))));
    const f = H('form', { class: 'sys-form' }, H('div', { class: 'sys-grid' }, field('Host', input('host', { required: true, placeholder: '192.168.1.50' })), field('Port', input('port', { type: 'number', value: 22 })), field('Benutzer', input('user', { required: true, value: 'root' })), field('Passwort', input('password', { type: 'password' }))),
      H('div', { class: 'sys-actions' }, btn('Verbinden', null, { type: 'submit', variant: 'solid', color: 'primary' })));
    f.addEventListener('submit', async (e) => { e.preventDefault(); try { const r = await api('POST', '/api/sys/ssh/adhoc', Object.fromEntries(new FormData(f))); openSession(r.id, r.name); } catch (err) { errToast(err); } });
    return H('div', { class: 'sys-connect' }, card('Gespeicherte Maschinen', [list, H('p', { class: 'sys-muted small' }, 'Maschinen verwaltest du unter „Maschinen“; agentverwaltete Systeme bekommen den Schlüssel per Klick auf „Terminal“ im Agenten.')]),
      card('Schnellverbindung (Passwort wird nicht gespeichert)', f));
  }
  function activate(s) {
    activeSess = s; renderTermTabs();
    put(termBody, s.el);
    requestAnimationFrame(() => { s.fit(); s.term.focus(); });
  }
  function closeSession(s) {
    s.ws?.close(); s.term.dispose();
    sessions.splice(sessions.indexOf(s), 1);
    if (activeSess === s) activeSess = sessions[sessions.length - 1] || null;
    if (activeSess) activate(activeSess); else renderTerminal();
  }

  const XTHEME = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (n) => `hsl(${css.getPropertyValue(n).trim().replace(/ /g, ', ').replace(/,\s*,/g, ',')})`;
    const dark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
    return dark ? { background: '#0b0b0d', foreground: '#e9eaec', cursor: v('--ck-primary-500'), selectionBackground: '#2b4a7a' }
      : { background: '#fbfbfc', foreground: '#17191c', cursor: v('--ck-primary-500'), selectionBackground: '#cfe0ff', black: '#17191c', brightBlack: '#5c616b', white: '#c8ccd2', brightWhite: '#e9eaec', yellow: '#9a6a00', brightYellow: '#b07c00' };
  };

  function openSession(target, label) {
    const s = { target, label, alive: false, cwd: '', follow: true };
    const termHost = H('div', { class: 'sys-xterm' });
    const fileList = H('ul', { class: 'sys-files' });
    const pathIn = input('path', { placeholder: '/' });
    const followSw = sw('follow', 'Ordner folgen', true);
    const upIn = H('input', { type: 'file', multiple: true, hidden: true });
    const filesPane = H('aside', { class: 'sys-sftp' },
      H('div', { class: 'sys-sftp-bar' },
        btn('', () => goto(parentOf(s.cwd)), { icon: 'back', iconOnly: true, title: 'Übergeordneter Ordner', variant: 'light' }),
        btn('', () => goto(''), { icon: 'home', iconOnly: true, title: 'Home', variant: 'light' }),
        btn('', () => goto(s.cwd), { icon: 'eye', iconOnly: true, title: 'Neu laden', variant: 'light' }),
        btn('', async () => { const n = await promptBox('Neuer Ordner', 'Name'); if (n) fsOp('mkdir', { path: join(s.cwd, n) }); }, { icon: 'folder-plus', iconOnly: true, title: 'Neuer Ordner', variant: 'light' }),
        btn('', async () => { const n = await promptBox('Neue Datei', 'Name'); if (n) { await api('POST', '/api/sys/sftp/write', { target, path: join(s.cwd, n), content: '' }).catch(errToast); goto(s.cwd); } }, { icon: 'file', iconOnly: true, title: 'Neue Datei', variant: 'light' }),
        H('label', { class: 'ck-btn', 'data-variant': 'light', 'data-size': 'sm', 'data-icon-only': '', title: 'Hochladen' }, ico('upload'), upIn),
        btn('', () => { if (s.cwd) s.send({ type: 'data', d: ` cd ${shq(s.cwd)}\r` }); s.term.focus(); }, { icon: 'chev', iconOnly: true, title: 'Terminal hierhin wechseln', variant: 'light' })),
      H('form', { class: 'sys-sftp-path', onsubmit: (e) => { e.preventDefault(); goto(pathIn.value); } }, pathIn),
      fileList, H('div', { class: 'sys-sftp-foot' }, followSw, H('span', { class: 'sys-muted small sys-sftp-info' })));
    const clipBtns = [H('button', { type: 'button', class: 'clip', title: 'Einfügen', onclick: () => pasteClip() }, '📋 Einfügen'), H('button', { type: 'button', class: 'clip', title: 'Kopieren', onclick: () => copyClip() }, '⧉ Kopieren')];
    const keys = H('div', { class: 'sys-keys' }, ...clipBtns, [['Esc', '\x1b'], ['Tab', '\t'], ['Strg', 'ctrl'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['|', '|'], ['~', '~'], ['/', '/'], ['-', '-']].map(([l, seq]) => H('button', {
      type: 'button', class: seq === 'ctrl' ? 'ctrl' : '',
      onclick: (e) => { if (seq === 'ctrl') { s.ctrl = !s.ctrl; e.currentTarget.classList.toggle('on', s.ctrl); } else s.send({ type: 'data', d: seq }); s.term.focus(); },
    }, l)));
    const viewSeg = H('div', { class: 'ck-segmented sys-mobile-switch', 'data-size': 'sm' },
      H('button', { type: 'button', class: 'ck-segmented__item', onclick: () => setMobile('files') }, 'Dateien'),
      H('button', { type: 'button', class: 'ck-segmented__item', 'data-selected': '', onclick: () => setMobile('term') }, 'Terminal'));
    s.el = H('div', { class: 'sys-sess show-term' }, viewSeg, filesPane, H('div', { class: 'sys-term-col' }, termHost, keys));
    function setMobile(which) { s.el.classList.toggle('show-term', which === 'term'); s.el.classList.toggle('show-files', which === 'files'); for (const [i, c] of [...viewSeg.children].entries()) c.toggleAttribute('data-selected', (i === 1) === (which === 'term')); if (which === 'term') requestAnimationFrame(() => s.fit()); }

    const term = new Terminal({ cursorBlink: true, fontSize: matchMedia('(max-width: 899px)').matches ? 12 : 13.5, fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--ck-font-mono') || 'monospace', theme: XTHEME(), scrollback: 5000, allowProposedApi: true });
    const fit = new FitAddon.FitAddon(); term.loadAddon(fit);
    s.term = term;
    s.fit = () => { if (!termHost.offsetParent) return; try { fit.fit(); s.send({ type: 'resize', cols: term.cols, rows: term.rows }); } catch { /* hidden */ } };
    s.send = (m) => { if (s.ws?.readyState === 1) s.ws.send(JSON.stringify(m)); };
    term.parser.registerOscHandler(7, (data) => {
      const pth = decodeURIComponent(data.replace(/^file:\/\/[^/]*/, ''));
      if (s.follow && pth && pth !== s.cwd) goto(pth);
      return true;
    });
    term.onData((d) => {
      if (s.ctrl && d.length === 1) { const c = d.toUpperCase().charCodeAt(0); if (c >= 64 && c <= 95) d = String.fromCharCode(c - 64); s.ctrl = false; keys.querySelector('.ctrl')?.classList.remove('on'); }
      s.send({ type: 'data', d });
    });
    // Zwischenablage: Clipboard-API (braucht HTTPS), sonst Eingabefeld als Fallback.
    async function pasteClip() {
      try { const t = await navigator.clipboard.readText(); if (t) { term.paste(t); term.focus(); return; } } catch { /* nicht erlaubt → Fallback */ }
      const ta = H('textarea', { class: 'sys-editor sys-paste-box', spellcheck: 'false', placeholder: 'Hier einfügen (lange drücken → Einfügen)' });
      const send = () => { if (ta.value) term.paste(ta.value); m.close(); term.focus(); };
      const m = modal('In Terminal einfügen', ta, { actions: [btn('Abbrechen', () => m.close(), { variant: 'light' }), btn('Senden', send, { variant: 'solid', color: 'primary' })] });
      setTimeout(() => ta.focus(), 30);
    }
    async function copyClip() {
      const sel = term.getSelection();
      if (sel) { try { await navigator.clipboard.writeText(sel); toast('Kopiert', 'success'); return; } catch { /* Fallback */ } }
      // Ohne Auswahl: sichtbaren Bildschirm + etwas Verlauf als markierbaren Text anzeigen.
      const b = term.buffer.active; const lines = [];
      for (let i = Math.max(0, b.length - 200); i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
      const ta = H('textarea', { class: 'sys-editor sys-paste-box', spellcheck: 'false', readonly: '' }); ta.value = sel || lines.join('\n').replace(/\n+$/, '');
      const m = modal('Text kopieren', ta, { actions: [H('span', { class: 'grow sys-muted small' }, 'Text markieren → Kopieren'), btn('Alles kopieren', async () => { try { await navigator.clipboard.writeText(ta.value); toast('Kopiert', 'success'); m.close(); } catch { ta.select(); document.execCommand('copy'); toast('Kopiert', 'success'); } }, { variant: 'solid', color: 'primary' }), btn('Schließen', () => m.close(), { variant: 'light' })] });
      setTimeout(() => { ta.scrollTop = ta.scrollHeight; }, 30);
    }
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !(e.ctrlKey && e.shiftKey)) return true;
      if (e.code === 'KeyC') { e.preventDefault(); copyClip(); return false; }
      if (e.code === 'KeyV') { e.preventDefault(); pasteClip(); return false; }
      return true;
    });
    termHost.addEventListener('contextmenu', (e) => { e.preventDefault(); if (term.hasSelection()) copyClip(); else pasteClip(); });
    new ResizeObserver(() => s.fit()).observe(termHost);
    followSw.querySelector('input').addEventListener('change', (e) => { s.follow = e.target.checked; });

    const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
    const join = (a, b) => (b.startsWith('/') ? b : `${a.replace(/\/$/, '')}/${b}`);
    const parentOf = (pth) => (pth && pth !== '/' ? pth.replace(/\/[^/]+\/?$/, '') || '/' : '/');
    async function fsOp(op, body) { try { await api('POST', `/api/sys/sftp/${op}`, { target, ...body }); goto(s.cwd); } catch (e) { errToast(e); } }
    let gotoGen = 0;
    async function goto(pth) {
      const g = ++gotoGen;
      try {
        const r = await api('GET', `/api/sys/sftp/list?target=${encodeURIComponent(target)}&path=${encodeURIComponent(pth || '')}`);
        if (g !== gotoGen) return;
        s.cwd = r.path; pathIn.value = r.path;
        filesPane.querySelector('.sys-sftp-info').textContent = `${r.items.length} Einträge`;
        put(fileList, ...r.items.filter((it) => it.name !== '.' && it.name !== '..').map((it) => {
          const isDir = /dir/.test(it.type);
          const li = H('li', { class: isDir ? 'dir' : 'file', tabindex: 0, draggable: isDir ? null : 'true' },
            ico(isDir ? 'folder' : 'file'), H('span', { class: 'n' }, it.name, /link/.test(it.type) ? H('i', { class: 'sys-muted' }, ' →') : null),
            H('span', { class: 's' }, isDir ? '' : fmtB(it.size)), H('span', { class: 'm' }, it.mode),
            H('button', { class: 'more', title: 'Aktionen', onclick: (e) => { e.stopPropagation(); fileMenu(it, e.currentTarget); } }, '⋯'));
          li.addEventListener('click', () => { if (isDir) goto(join(s.cwd, it.name)); else fileMenu(it, li); });
          return li;
        }));
      } catch (e) { if (g === gotoGen) errToast(e); }
    }
    function fileMenu(it, anchor) {
      document.querySelector('.sys-pop')?.remove();
      const full = join(s.cwd, it.name); const isDir = /dir/.test(it.type);
      const item = (label, fn, danger) => H('button', { class: danger ? 'danger' : '', onclick: () => { pop.remove(); fn(); } }, label);
      const pop = H('div', { class: 'sys-pop' },
        isDir ? item('Öffnen', () => goto(full)) : item('Bearbeiten', () => editFile(full)),
        isDir ? null : item('Herunterladen', () => { location.href = `/api/sys/sftp/download?target=${encodeURIComponent(target)}&path=${encodeURIComponent(full)}`; }),
        item('Pfad ins Terminal', () => { s.send({ type: 'data', d: shq(full) }); s.term.focus(); }),
        item('Umbenennen', async () => { const n = await promptBox('Umbenennen', 'Neuer Name', it.name); if (n && n !== it.name) fsOp('rename', { from: full, to: join(s.cwd, n) }); }),
        item('Rechte ändern', async () => { const n = await promptBox('Rechte', `Oktal (aktuell ${it.mode})`, it.mode.slice(-3)); if (n) fsOp('chmod', { path: full, mode: n }); }),
        item('Löschen', async () => { if (await confirmBox(`${isDir ? 'Ordner' : 'Datei'} „${it.name}“${isDir ? ' samt Inhalt' : ''} löschen?`, 'Löschen')) fsOp('delete', { path: full }); }, true));
      document.body.append(pop);
      const r = anchor.getBoundingClientRect();
      pop.style.top = `${Math.min(r.bottom + 4, innerHeight - pop.offsetHeight - 8)}px`; pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`;
      setTimeout(() => document.addEventListener('click', () => pop.remove(), { once: true }), 0);
    }
    async function editFile(full) {
      let r; try { r = await api('GET', `/api/sys/sftp/read?target=${encodeURIComponent(target)}&path=${encodeURIComponent(full)}`); } catch (e) { return errToast(e); }
      const ta = H('textarea', { class: 'sys-editor', spellcheck: 'false' }); ta.value = r.content;
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end'); }
        if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveF(); }
      });
      const saveF = () => api('POST', '/api/sys/sftp/write', { target, path: full, content: ta.value }).then(() => toast('Gespeichert', 'success'), errToast);
      const m = modal(full, ta, { full: true, actions: [H('span', { class: 'grow sys-muted small' }, `${label} · Strg+S speichert`), btn('Schließen', () => m.close(), { variant: 'light' }), btn('Speichern', saveF, { variant: 'solid', color: 'primary' })] });
      setTimeout(() => ta.focus(), 30);
    }
    async function uploadFiles(files) {
      if (!files.length) return;
      const fd = new FormData(); for (const fl of files) fd.append('files', fl);
      toast(`Lade ${files.length} Datei(en) hoch …`);
      try { await api('POST', `/api/sys/sftp/upload?target=${encodeURIComponent(target)}&path=${encodeURIComponent(s.cwd)}`, fd); toast('Hochgeladen', 'success'); goto(s.cwd); } catch (e) { errToast(e); }
    }
    upIn.addEventListener('change', () => { uploadFiles([...upIn.files]); upIn.value = ''; });
    filesPane.addEventListener('dragover', (e) => { e.preventDefault(); filesPane.classList.add('drop'); });
    filesPane.addEventListener('dragleave', () => filesPane.classList.remove('drop'));
    filesPane.addEventListener('drop', (e) => { e.preventDefault(); filesPane.classList.remove('drop'); uploadFiles([...e.dataTransfer.files]); });

    function connectWs() {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/term`);
      s.ws = ws;
      ws.onopen = () => { fit.fit(); ws.send(JSON.stringify({ type: 'open', target, cols: term.cols, rows: term.rows })); };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'data') term.write(m.d);
        else if (m.type === 'ready') { s.alive = true; renderTermTabs(); goto(''); }
        else if (m.type === 'error') term.write(`\r\n\x1b[31m${m.message}\x1b[0m\r\n`);
        else if (m.type === 'exit') term.write('\r\n\x1b[90m[Sitzung beendet – Enter verbindet neu]\x1b[0m\r\n');
      };
      ws.onclose = () => { s.alive = false; renderTermTabs(); };
    }
    term.onKey(({ domEvent }) => { if (!s.alive && domEvent.key === 'Enter' && s.ws?.readyState !== 0) { term.reset(); connectWs(); } });
    sessions.push(s);
    activate(s);
    term.open(termHost);
    connectWs();
  }

  // ---------- Einstellungen ----------
  async function mountSettings(target) {
    if (!target) return;
    panes.settings = target;
    put(target, H('h2', { class: 'sys-settings-title' }, 'Systemverwaltung'), H('p', { class: 'sys-muted' }, 'Lade …'));
    try { await renderSettings(); target.prepend(H('h2', { class: 'sys-settings-title' }, 'Systemverwaltung')); } catch (e) { put(target, H('p', { class: 'sys-err' }, e.message)); }
  }
  async function renderSettings() {
    const [cfg, setup] = await Promise.all([api('GET', '/api/sys/pve/config'), api('GET', '/api/sys/agents/setup')]);
    const p = panes.settings;
    const f = H('form', { class: 'sys-form' },
      H('div', { class: 'sys-grid' }, field('Proxmox-URL', input('url', { value: cfg.url, placeholder: 'https://192.168.1.10:8006' })), field('Token-ID', input('tokenId', { value: cfg.tokenId, placeholder: 'root@pam!claude' }))),
      field('Token-Secret', input('secret', { type: 'password', placeholder: cfg.hasSecret ? '•••••• gespeichert – leer lassen zum Behalten' : 'UUID aus Proxmox' })),
      sw('insecure', 'Selbstsigniertes Proxmox-Zertifikat akzeptieren', cfg.insecure),
      H('div', { class: 'sys-actions' }, btn('Speichern & testen', null, { type: 'submit', variant: 'solid', color: 'primary' })), H('p', { class: 'sys-msg' }));
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const b = Object.fromEntries(new FormData(f)); b.insecure = f.insecure.checked; if (!b.secret) delete b.secret;
      const msg = f.querySelector('.sys-msg');
      try { const r = await api('PUT', '/api/sys/pve/config', b); msg.textContent = r.test ? (r.test.ok ? `✓ Verbunden – Proxmox VE ${r.test.version}` : `✗ ${r.test.error}`) : 'Gespeichert'; msg.dataset.ok = r.test?.ok ? '1' : '0'; f.secret.value = ''; } catch (err) { msg.textContent = err.message; msg.dataset.ok = '0'; }
    });
    const ag = H('form', { class: 'sys-form' }, field('Agent-Adresse (wie Agenten den Server erreichen)', input('agentUrl', { value: setup.agentUrl }), `Standard: LAN-IP dieses Servers, Port ${setup.port}`),
      H('div', { class: 'sys-actions wrap' }, btn('Speichern', null, { type: 'submit', variant: 'solid', color: 'primary' }),
        btn('Registrierungs-Token erneuern', async () => { if (await confirmBox('Neuen Token erzeugen? Bereits installierte Agenten laufen weiter, nur alte Installationsbefehle werden ungültig.', 'Erneuern', 'warning')) { await api('PUT', '/api/sys/agents/setup', { rotateToken: true }).catch(errToast); toast('Token erneuert', 'success'); } }, { variant: 'light', color: 'warning' })),
      H('p', { class: 'sys-muted small mono' }, `Zertifikat-Pin: ${setup.pin}`));
    ag.addEventListener('submit', async (e) => { e.preventDefault(); try { await api('PUT', '/api/sys/agents/setup', { agentUrl: ag.agentUrl.value.trim() }); toast('Gespeichert', 'success'); } catch (err) { errToast(err); } });
    put(p, 
      card('Proxmox VE', [H('p', { class: 'sys-muted small' }, 'In Proxmox unter Rechenzentrum → Berechtigungen → API-Token einen Token anlegen (z. B. root@pam!claude, „Privilegientrennung“ aus oder Rolle PVEAdmin auf /). Für den One-Click-Installer auf dem Speicher „local“ die Inhaltstypen „Import“ und „Snippets“ aktivieren.'), f]),
      card('Agenten', ag), await discoverySettings());
  }

  async function discoverySettings() {
    const r = await api('GET', '/api/sys/discovery');
    let subnets = r.config.subnets.map((x) => ({ ...x }));
    const rows = H('div', { class: 'sys-subnets' });
    const draw = () => put(rows, subnets.map((sn, i) => {
      const c = input('cidr', { value: sn.cidr, placeholder: '192.168.1.0/24' }); c.addEventListener('input', () => { sn.cidr = c.value; });
      const n = input('name', { value: sn.name, placeholder: 'Name' }); n.addEventListener('input', () => { sn.name = n.value; });
      const en = sw('en', 'aktiv', sn.enabled); en.querySelector('input').addEventListener('change', (e) => { sn.enabled = e.target.checked; });
      return H('div', { class: 'sys-subnet' }, c, n, en, btn('', () => { subnets.splice(i, 1); draw(); }, { icon: 'trash', iconOnly: true, title: 'Entfernen', variant: 'light', color: 'danger' }));
    }));
    draw();
    const iv = select('interval', [['0', 'nur manuell'], ['1', 'stündlich'], ['6', 'alle 6 Std'], ['12', 'alle 12 Std'], ['24', 'täglich']], String(r.config.intervalHours));
    const ps = sw('ports', 'Beim Scan auch Ports erkennen (Top 100, nur Netze ≥ /22)', r.config.portScan);
    const sugg = r.suggest.filter((x) => !subnets.some((y) => y.cidr === x.cidr));
    return card('Netzwerk-Discovery', [H('p', { class: 'sys-muted small' }, 'nmap-Ping-Scan dieser Subnetze plus ARP-Tabellen aller Agenten. Ein /16 dauert einige Minuten.'), rows,
      H('div', { class: 'sys-actions wrap' }, btn('Subnetz', () => { subnets.push({ cidr: '', name: '', enabled: true }); draw(); }, { icon: 'plus', variant: 'light' }), sugg.map((x) => btn(`${x.cidr} (${x.iface})`, () => { subnets.push({ cidr: x.cidr, name: x.iface, enabled: true }); draw(); }, { icon: 'plus', variant: 'light' }))),
      H('div', { class: 'sys-grid' }, field('Automatischer Scan', iv)), ps,
      H('div', { class: 'sys-actions' }, btn('Speichern', async () => { try { await api('PUT', '/api/sys/discovery', { subnets: subnets.filter((x) => x.cidr.trim()), intervalHours: Number(iv.value), portScan: ps.querySelector('input').checked }); toast('Gespeichert', 'success'); } catch (e) { errToast(e); } }, { variant: 'solid', color: 'primary' }))]);
  }

    // „Maschinen“: the existing hosts page, moved into the System area.
  async function renderMachines() {
    const hv = document.getElementById('hostsView');
    if (hv && hv.parentElement !== panes.machines) { hv.classList.remove('view', 'page'); hv.classList.add('sys-hosts'); panes.machines.append(hv); }
    if (hv) hv.hidden = false;
    if (!panes.machines.querySelector('.sys-keyexport-bar')) {
      panes.machines.prepend(H('div', { class: 'sys-keyexport-bar' },
        H('span', { class: 'sys-muted small grow' }, 'SSH-Schlüssel auch außerhalb von NovaClaude nutzen (PC, Termius …)'),
        btn('Alle Schlüssel als ZIP', () => { location.href = '/api/hosts-keys.zip'; }, { icon: 'down', variant: 'light' })));
    }
    if (typeof loadHosts === 'function') await loadHosts();
  }

  async function keyExport(alias) {
    let k; try { k = await api('GET', `/api/hosts/${encodeURIComponent(alias)}/key`); } catch (e) { return errToast(e); }
    const copy = async (text, what) => { try { await navigator.clipboard.writeText(text); toast(`${what} kopiert`, 'success'); } catch { toast('Kopieren nicht erlaubt – Text markieren', 'danger'); } };
    const dl = (type) => { location.href = `/api/hosts/${encodeURIComponent(alias)}/key?download=${type}`; };
    const block = (title, text, actions, rows) => {
      const ta = H('textarea', { class: 'sys-editor sys-key-box', spellcheck: 'false', readonly: '', rows }); ta.value = text;
      return H('div', { class: 'sys-key-sec' }, H('div', { class: 'sys-key-head' }, H('strong', null, title), H('span', { class: 'grow' }), ...actions), ta);
    };
    const body = H('div', { class: 'sys-key-export' },
      H('p', { class: 'sys-muted small' }, '⚠️ Der private Schlüssel gewährt Zugriff auf die Maschine – nur auf eigenen Geräten speichern. Auf Linux/macOS: chmod 600.'),
      block('Privater Schlüssel', k.private, [btn('Kopieren', () => copy(k.private, 'Privater Schlüssel'), { variant: 'light' }), btn('Download', () => dl('private'), { icon: 'down', variant: 'light' })], 8),
      block('Öffentlicher Schlüssel', k.public, [btn('Kopieren', () => copy(k.public, 'Öffentlicher Schlüssel'), { variant: 'light' }), btn('Download', () => dl('public'), { icon: 'down', variant: 'light' })], 2),
      block('~/.ssh/config', k.config, [btn('Kopieren', () => copy(k.config, 'Config'), { variant: 'light' })], 6),
      block('Befehl', k.command, [btn('Kopieren', () => copy(k.command, 'Befehl'), { variant: 'light' })], 1));
    const m = modal(`SSH-Schlüssel · ${alias}`, body, { actions: [btn('Schließen', () => m.close(), { variant: 'light' })] });
  }

  window.SysUI = { show, openTerminal, installViaSsh, mountSettings, keyExport };
})();
