'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const icon = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#i-${name}`); s.append(u); return s; };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let status = {};
let me = '';
let view = 'chat';
let current = null;          // current Claude session id
let pendingRef = null;       // clientRef of a new chat waiting for its id
let running = new Set();
let attachments = [];
let sessions = [];
let hosts = [];
let pcs = [];                // gekoppelte PCs (Desktop-App)
const isPc = (m) => String(m).startsWith('pc:');
const pcOf = (m) => pcs.find((p) => `pc:${p.id}` === m);
const machineName = (m) => (m === 'local' ? 'Projekte' : isPc(m) ? (pcOf(m)?.name || 'PC') : m);
let ctx = [];                // [{ machine: 'local' | alias, path }]
let ws = null;
let wsRetry = 0;
const opts = { model: '', effort: '', fast: false, plan: false };

// ---------- Theme ----------
function applyTheme(t) { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
applyTheme(store.get('cw.theme', ''));
$('#themeBtn').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const t = dark ? 'light' : 'dark'; store.set('cw.theme', t); applyTheme(t); closeMenus();
});

// ---------- API ----------
async function api(method, url, body) {
  const o = { method, headers: {}, credentials: 'same-origin' };
  if (body instanceof FormData) o.body = body;
  else if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  const res = await fetch(url, o);
  if (res.status === 401 && !/\/login(\/pin)?$/.test(url)) { showLogin(); throw new Error('Nicht angemeldet'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `HTTP ${res.status}`); e.status = res.status; e.data = data; throw e; }
  return data;
}
function alertBox(text) { $('#dlgText').textContent = text; $('#dlg').showModal(); }

// ---------- Login ----------
function showLogin() {
  $('#app').hidden = true; $('#login').hidden = false;
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  fetch('/api/me', { credentials: 'same-origin' }).then((x) => x.json()).then((r) => { if (r.pin) loginPane('pinForm'); }).catch(() => {});
}
$('#pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#pinErr').textContent = '';
  try {
    await api('POST', '/api/login/pin', { pin: new FormData(e.target).get('pin') });
    e.target.reset(); start();
  } catch (err) { $('#pinErr').textContent = err.message; e.target.reset(); }
});
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#loginErr').textContent = '';
  try {
    await api('POST', '/api/login', { username: f.get('username'), password: f.get('password'), totp: f.get('totp') });
    e.target.reset(); start();
  } catch (err) { $('#loginErr').textContent = err.message; }
});
$('#logoutBtn').addEventListener('click', async () => { await api('POST', '/api/logout').catch(() => {}); showLogin(); });

// ---------- Menus ----------
function closeMenus(except) { for (const m of $$('.menu')) if (m !== except) m.hidden = true; }
function toggleMenu(menu) { const open = menu.hidden; closeMenus(); menu.hidden = !open; }
document.addEventListener('click', (e) => { if (!e.target.closest('.pop-anchor, .side-foot')) closeMenus(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
$('#userBtn').addEventListener('click', () => toggleMenu($('#userMenu')));

// ---------- Sidebar / views ----------
const isNarrow = () => matchMedia('(max-width: 899px)').matches;
function openSide(open) { $('#app').classList.toggle('side-open', open); }
$('#menuBtn').addEventListener('click', () => openSide(true));
$('#backdrop').addEventListener('click', () => openSide(false));
function setCollapsed(c) { $('#app').classList.toggle('collapsed', c); store.set('cw.collapsed', c ? '1' : ''); }
$('#sideToggle').addEventListener('click', () => setCollapsed(true));
$('#sideOpen').addEventListener('click', () => setCollapsed(false));

const TITLES = { notes: 'Notizen', files: 'Projekte', sys: 'System', hosts: 'Maschinen', browser: 'Browser', settings: 'Einstellungen' };
function showView(v) {
  // "Maschinen" lives inside System now.
  if (v === 'hosts') { localStorage.setItem('cw.sysTab', 'machines'); v = 'sys'; }
  if (view === 'notes' && v !== 'notes') flushNote();
  view = v;
  for (const b of $$('.nav button')) b.classList.toggle('active', b.dataset.view === v && v !== 'chat');
  for (const id of ['chat', 'notes', 'files', 'sys', 'browser', 'settings']) $(`#${id}View`).hidden = id !== v;
  if (isNarrow()) openSide(false);
  if (v === 'files') refreshGitLocal().then(() => loadFs(fsPath || status.projectRoot));
  if (v === 'sys') window.SysUI?.show();
  if (v === 'settings') { loadSettingsView(); window.SysUI?.mountSettings($('#sysSettingsBox')); }
  if (v === 'browser' && !$('#browserFrame').src) $('#browserFrame').src = '/browser/';
  if (v === 'notes') loadNotes();
  updateTitle();
}
for (const b of $$('.nav button')) b.addEventListener('click', () => showView(b.dataset.view));
const newChat = () => { showView('chat'); openSession(null); };
$('#newBtn').addEventListener('click', newChat);
$('#newBtnTop').addEventListener('click', newChat);

// ---------- Sessions ----------
const fmtTime = (t) => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

let showArchive = false;
const collapsed = new Set(JSON.parse(store.get('cw.collapsedProj') || '[]'));
let sessMenu = null;
function closeSessMenu() { sessMenu?.remove(); sessMenu = null; }
document.addEventListener('click', (e) => { if (!e.target.closest('.sess-more, .sess-menu')) closeSessMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSessMenu(); });

async function patchSession(id, body) {
  try { await api('PATCH', `/api/sessions/${id}`, body); } catch (err) { return alertBox(err.message); }
  loadSessions();
}

function openSessMenu(btn, s) {
  closeSessMenu();
  const m = el('div', 'menu sess-menu');
  const item = (label, fn, cls) => { const b = el('button', cls || '', label); b.addEventListener('click', (e) => { e.stopPropagation(); closeSessMenu(); fn(); }); m.append(b); };
  const pick = el('button', '', s.project ? `Projekt: ${s.project} ▸` : 'Projekt zuweisen ▸');
  pick.addEventListener('click', async (e) => {
    e.stopPropagation();
    let dirs = [];
    try { dirs = (await api('GET', `/api/fs?path=${encodeURIComponent(status.projectRoot)}`)).items.filter((x) => x.dir && !x.name.startsWith('.') && !['notizen', 'uploads'].includes(x.name)).map((x) => x.name); } catch { /* list stays empty */ }
    const names = [...new Set([...dirs, ...sessions.map((x) => x.project).filter(Boolean)])].sort((x, y) => x.localeCompare(y, 'de'));
    m.replaceChildren();
    const opt = (label, val, cls) => { const b = el('button', cls || '', label); b.addEventListener('click', (ev) => { ev.stopPropagation(); closeSessMenu(); patchSession(s.id, { project: val }); }); m.append(b); };
    for (const n of names) opt((n === s.project ? '✓ ' : '📁 ') + n, n);
    if (s.project) opt('Kein Projekt', '');
    const nb = el('button', '', '＋ Neues Projekt…');
    nb.addEventListener('click', (ev) => { ev.stopPropagation(); closeSessMenu(); const n = prompt('Name des neuen Projekts:'); if (n && n.trim()) patchSession(s.id, { project: n.trim() }); });
    m.append(nb);
  });
  m.append(pick);
  item(s.archived ? 'Aus Archiv holen' : 'Archivieren', () => patchSession(s.id, { archived: !s.archived }));
  item('Löschen', async () => {
    if (!confirm(`Chat „${s.title.slice(0, 60)}“ endgültig löschen?`)) return;
    try { await api('DELETE', `/api/sessions/${s.id}`); } catch (err) { return alertBox(err.message); }
    if (current === s.id) { newChat(); store.set('cw.session', ''); }
    loadSessions();
  }, 'danger');
  document.body.append(m);
  const r = btn.getBoundingClientRect();
  m.style.cssText = `position:fixed;bottom:auto;left:auto;min-width:200px;top:${Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8)}px;right:${Math.max(8, innerWidth - r.right)}px`;
  sessMenu = m;
}

// Several callers (reconnect, 'running', run end …) fire at once; only the newest call may render.
let sessGen = 0;
async function loadSessions() {
  const gen = ++sessGen;
  let list;
  try { list = await api('GET', '/api/sessions'); } catch { return; }
  let dirs = [];
  try { dirs = (await api('GET', `/api/fs?path=${encodeURIComponent(status.projectRoot)}`)).items.filter((x) => x.dir && !x.name.startsWith('.') && !['notizen', 'uploads'].includes(x.name)).map((x) => x.name); } catch { /* keep going without folders */ }
  if (gen !== sessGen) return;
  sessions = list;
  const ul = document.createDocumentFragment();
  const row = (s) => {
    const li = el('li', s.id === current && view === 'chat' ? 'active' : '');
    if (running.has(s.id)) li.append(el('span', 'dot'));
    li.append(s.title); li.title = `${s.title}\n${fmtTime(s.updated)}${s.model ? `\n${s.model}` : ''}`;
    if (s.model) li.append(el('small', 'sess-model', PROVIDER_NAMES[s.model.split(':')[0]] || ''));
    li.addEventListener('click', () => { showView('chat'); openSession(s.id); });
    const more = el('button', 'sess-more', '⋯'); more.title = 'Mehr'; more.setAttribute('aria-label', 'Mehr Optionen');
    more.addEventListener('click', (e) => { e.stopPropagation(); if (sessMenu && sessMenu.dataset.id === s.id) return closeSessMenu(); openSessMenu(more, s); sessMenu.dataset.id = s.id; });
    li.append(more);
    return li;
  };
  const active = sessions.filter((s) => !s.archived).slice(0, 80);
  const loose = active.filter((s) => !s.project);
  for (const s of loose) ul.append(row(s));
  const projects = [...new Set([...dirs, ...active.map((s) => s.project).filter(Boolean)])].sort((x, y) => x.localeCompare(y, 'de'));
  for (const p of projects) {
    const mine = active.filter((x) => x.project === p);
    const open = !collapsed.has(p);
    const h = el('li', 'proj-li', `${open ? '▾' : '▸'} 📁 ${p}${mine.length ? ` (${mine.length})` : ''}`);
    h.addEventListener('click', () => { if (open) collapsed.add(p); else collapsed.delete(p); store.set('cw.collapsedProj', JSON.stringify([...collapsed])); loadSessions(); });
    const go = el('button', 'sess-more', '›'); go.title = 'Ordner öffnen';
    go.addEventListener('click', (e) => { e.stopPropagation(); showView('files'); loadFs(`${status.projectRoot}/${p}`).then(() => { fsProject = p; renderFsChats(); }); });
    h.append(go);
    ul.append(h);
    if (open) for (const s of mine) { const li = row(s); li.classList.add('nested'); ul.append(li); }
  }
  if (!active.length) ul.append(el('li', 'empty-li', 'Noch keine Chats'));
  const arch = sessions.filter((s) => s.archived);
  if (arch.length) {
    const h = el('li', 'proj-li arch-li', `${showArchive ? '▾' : '▸'} Archiv (${arch.length})`);
    h.addEventListener('click', () => { showArchive = !showArchive; loadSessions(); });
    ul.append(h);
    if (showArchive) for (const s of arch) ul.append(row(s));
  }
  $('#sessionList').replaceChildren(ul);
  renderFsChats();
  updateTitle();
}

function updateTitle() {
  let t = TITLES[view];
  if (view === 'chat') t = current ? (sessions.find((x) => x.id === current)?.title || 'Chat') : '';
  $('#viewTitle').textContent = t;
  const proj = view === 'chat' && current ? sessions.find((x) => x.id === current)?.project : '';
  const chip = $('#projChip'); chip.hidden = !proj; chip.textContent = proj ? '📁 ' + proj : '';
  document.title = t ? `${t} · NovaClaude` : 'NovaClaude';
}

let openGen = 0;
async function openSession(id) {
  const gen = ++openGen;
  current = id; pendingRef = null;
  store.set('cw.session', id || '');
  history.replaceState(null, '', id ? `#s=${id}` : '#');
  resetRender();
  updateTitle(); updateRunningUi(); loadSessions();
  if (!id) { if (!isNarrow()) promptEl.focus(); return; }
  try {
    const data = await api('GET', `/api/sessions/${id}`);
    if (gen !== openGen) return;
    resetRender();
    if (data.model) { if (opts.model !== data.model) { opts.model = data.model; renderOpts(); } }
    else if (isExt(opts.model)) { opts.model = ''; renderOpts(); }
    data.events.forEach(renderEvent);
  } catch (e) { if (gen !== openGen) return; renderEvent({ k: 'error', text: e.message }); }
  wsSend({ type: 'subscribe', sessionId: id });
  scrollDown(true);
}

// ---------- Empty state ----------
function greeting() {
  const h = new Date().getHours();
  const g = h < 5 ? 'Gute Nacht' : h < 11 ? 'Guten Morgen' : h < 17 ? 'Hallo' : h < 22 ? 'Guten Abend' : 'Gute Nacht';
  return me ? `${g}, ${me}` : g;
}
const SUGGESTIONS = [
  ['server', 'Systemstatus prüfen', 'Prüfe den Zustand dieses Servers: Auslastung, Speicherplatz, Dienste mit Fehlern und anstehende Updates. Fasse kurz zusammen.'],
  ['folder', 'Projekt anlegen', 'Lege unter /home/project ein neues Projekt an für: '],
  ['note', 'Notizen zusammenfassen', 'Lies meine Notizen und fasse die offenen Punkte zusammen.'],
  ['bolt', 'Docker-Container', 'Liste alle Docker-Container auf allen meinen Maschinen auf und zeige, welche nicht laufen.'],
];
function renderSuggestions() {
  const box = $('#suggestions'); box.replaceChildren();
  for (const [ic, label, text] of SUGGESTIONS) {
    const b = el('button'); b.append(icon(ic), label);
    b.addEventListener('click', () => { promptEl.value = text; autosize(); promptEl.focus(); promptEl.setSelectionRange(text.length, text.length); });
    box.append(b);
  }
}
function updateEmpty() {
  const empty = !msgs.children.length && !current;
  $('#chatView').classList.toggle('empty', empty);
  if (empty) $('#greeting').textContent = greeting();
}

// ---------- Rendering ----------
const scroller = $('#messages');
const msgs = $('#msgCol');
let cur = null;
let tools = new Map();
let typing = null;

function resetRender() { msgs.replaceChildren(); cur = null; tools = new Map(); typing = null; updateEmpty(); }
// Mitscrollen nur, solange man unten ist: Wer beim Streamen nach oben scrollt, bleibt in Ruhe lesen,
// bis er wieder ganz unten ist oder auf „Neueste“ tippt.
let stick = true; let lastTop = 0; let userAt = 0;
const userInput = () => { userAt = Date.now(); };
function nearBottom(px = 140) { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < px; }
function updateJump() { $('#jumpNew').hidden = stick || nearBottom(60); }
scroller.addEventListener('wheel', (e) => { userInput(); if (e.deltaY < 0) { stick = false; updateJump(); } }, { passive: true });
scroller.addEventListener('touchmove', () => { userInput(); stick = false; }, { passive: true });
scroller.addEventListener('pointerdown', userInput, { passive: true });
scroller.addEventListener('keydown', userInput);
scroller.addEventListener('scroll', () => {
  const top = scroller.scrollTop;
  if (nearBottom(40)) stick = true;
  else if (top < lastTop - 4 && Date.now() - userAt < 1500) stick = false;
  lastTop = top; updateJump();
}, { passive: true });
function scrollDown(force) {
  if (force) stick = true;
  if (!stick) return updateJump();
  requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; lastTop = scroller.scrollTop; updateJump(); });
}
$('#jumpNew').addEventListener('click', () => { scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); stick = true; updateJump(); });

function md(target, raw) {
  target.innerHTML = DOMPurify.sanitize(marked.parse(raw, { breaks: true, gfm: true }));
  for (const c of target.querySelectorAll('code')) {
    if (c.parentElement.tagName !== 'PRE' && /^\/[^\s`]+$/.test(c.textContent) && c.textContent.startsWith(status.projectRoot || '/home/project')) {
      c.classList.add('path'); c.title = 'Öffnen'; c.addEventListener('click', () => openPath(c.textContent));
    }
  }
  for (const a of target.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
}

let mdPending = false;
function scheduleMd() {
  if (mdPending) return; mdPending = true;
  requestAnimationFrame(() => { mdPending = false; if (cur) { md(cur.el, cur.raw); scrollDown(); } });
}

function toolSummary(input = {}) {
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.query || input.description || input.prompt
    || Object.values(input).find((x) => typeof x === 'string') || '';
  return String(v).split('\n')[0].slice(0, 200);
}

function setTyping(on) {
  if (on && !typing) { typing = el('div', 'msg typing'); typing.append(icon('logo'), 'Claude arbeitet …'); }
  if (!on && typing) { typing.remove(); typing = null; }
  if (typing) msgs.append(typing);
}

function iconBtn(name, title, fn) {
  const b = el('button', 'icon-btn'); b.title = title; b.setAttribute('aria-label', title); b.append(icon(name));
  b.addEventListener('click', () => fn(b)); return b;
}

function addMsgActions(bubble, raw) {
  const bar = el('div', 'msg-actions');
  bar.append(
    iconBtn('copy', 'Kopieren', async (b) => { try { await navigator.clipboard.writeText(raw); b.classList.add('done'); } catch { alertBox(raw); } }),
    iconBtn('speaker', 'Vorlesen', (b) => speak(raw, b)),
    iconBtn('save', 'Als Notiz speichern', async (b) => {
      try { await api('POST', '/api/notes', { content: raw.trimStart().startsWith('#') ? raw : `# Aus Chat ${fmtTime(Date.now())}\n\n${raw}` }); b.classList.add('done'); b.title = 'In Notizen gespeichert'; } catch (e) { alertBox(e.message); }
    }),
  );
  bubble.after(bar);
}

function ctxChip(text, removable) {
  const c = el('span', 'chip ctx');
  c.append(icon(text.startsWith('Maschine') ? 'server' : 'folder'), el('span', '', text));
  if (removable) { const x = el('button'); x.append(icon('x')); x.setAttribute('aria-label', 'Entfernen'); x.addEventListener('click', removable); c.append(x); }
  return c;
}

function renderEvent(ev) {
  const live = running.has(current);
  switch (ev.k) {
    case 'user': {
      cur = null;
      const d = el('div', 'msg user', ev.text);
      if (ev.attachments?.length || ev.context?.length) {
        const c = el('div', 'chips');
        (ev.context || []).forEach((t) => c.append(ctxChip(t)));
        (ev.attachments || []).forEach((p) => { const ch = el('span', 'chip'); ch.append(icon(/\.(png|jpe?g|gif|webp|heic)$/i.test(p) ? 'image' : 'file'), el('span', '', p.split('/').pop())); c.append(ch); });
        d.append(c);
      }
      msgs.append(d); scrollDown(true); break;
    }
    case 'delta':
      if (!cur) { cur = { el: el('div', 'msg md'), raw: '' }; msgs.append(cur.el); }
      cur.raw += ev.text; scheduleMd(); break;
    case 'text_final':
      if (!cur) { cur = { el: el('div', 'msg md'), raw: '' }; msgs.append(cur.el); }
      cur.raw = ev.text; md(cur.el, cur.raw); addMsgActions(cur.el, cur.raw); cur = null; scrollDown(); break;
    case 'tool': {
      cur = null;
      const d = el('details', 'tool');
      const s = el('summary');
      s.append(el('b', '', ev.name), el('span', '', toolSummary(ev.input)), el('i', 'st', '…'));
      const body = el('div', 'body'); body.append(el('pre', '', JSON.stringify(ev.input, null, 2)));
      d.append(s, body); msgs.append(d); tools.set(ev.id, d); scrollDown(); break;
    }
    case 'tool_result': {
      const d = tools.get(ev.id); if (!d) break;
      d.classList.add(ev.is_error ? 'err' : 'ok');
      d.querySelector('.st').textContent = ev.is_error ? 'Fehler' : '✓';
      if (ev.text) d.querySelector('.body').append(el('pre', '', ev.text));
      break;
    }
    case 'result': {
      cur = null;
      const parts = [`${Math.round((ev.ms || 0) / 1000)} s`, `${ev.turns || 0} Schritte`, ev.via || 'über dein Abo'];
      if (status.limit && !ev.via) parts.push(limitText(status.limit));
      if (!ev.ok) parts.unshift('Abgebrochen');
      msgs.append(el('div', 'msg meta', parts.join(' · ')));
      if (ev.error) msgs.append(el('div', 'msg error', ev.error));
      if (!ev.ok) refreshAuthWarn();
      scrollDown(); break;
    }
    case 'limit':
      status.limit = ev; renderLimit();
      if (ev.overage) msgs.append(el('div', 'msg error', 'Achtung: Dein Abo-Limit ist erreicht, Claude nutzt gerade kostenpflichtige Extra-Nutzung. Abschalten kannst du sie auf claude.ai unter Einstellungen → Nutzung.'));
      break;
    case 'error': msgs.append(el('div', 'msg error', ev.text)); scrollDown(); break;
    default: break;
  }
  setTyping(live && ev.k !== 'end');
  updateEmpty();
}

// ---------- Plan usage ----------
const LIMIT_NAMES = { five_hour: '5-Std-Limit', seven_day: 'Wochenlimit', seven_day_opus: 'Opus-Wochenlimit', seven_day_sonnet: 'Sonnet-Wochenlimit' };
function limitText(l) {
  const name = LIMIT_NAMES[l.type] || 'Abo-Limit';
  if (l.utilization == null) return l.status === 'rejected' ? `${name} erreicht` : `${name} ok`;
  const pct = Math.round(l.utilization <= 1 ? l.utilization * 100 : l.utilization);
  return `${name} ${pct} %`;
}
function renderLimit() {
  const l = status.limit;
  $('#hostLabel').textContent = l ? `Abo · ${limitText(l)}${l.overage ? ' · Extra-Nutzung!' : ''}` : `Abo · ${status.user}@${status.hostname}`;
}

// ---------- WebSocket ----------
function wsSend(m) { if (ws?.readyState === 1) { ws.send(JSON.stringify(m)); return true; } return false; }

function connect() {
  if (ws && ws.readyState <= 1) return;
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { wsRetry = 0; if (current) openSession(current); };
  ws.onclose = (e) => {
    ws = null;
    if (e.code === 4001) return showLogin();
    setTimeout(connect, Math.min(1000 * 2 ** wsRetry++, 15000));
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'running') {
      const was = running.has(current);
      running = new Set(m.ids); updateRunningUi();
      if (was && !running.has(current)) setTyping(false);
      loadSessions(); renderQueue(); drainQueues();
    } else if (m.type === 'started') {
      if (m.clientRef && m.clientRef === pendingRef) {
        current = m.sessionId; pendingRef = null; store.set('cw.session', current);
        history.replaceState(null, '', `#s=${current}`);
      }
      running.add(m.sessionId); updateRunningUi();
    } else if (m.type === 'replay' && m.sessionId === current) {
      running.add(current); m.events.forEach(renderEvent); scrollDown(true);
    } else if (m.type === 'event' && m.sessionId === current) {
      if (m.ev.k === 'end') { running.delete(current); updateRunningUi(); setTyping(false); loadSessions(); }
      renderEvent(m.ev);
    } else if (m.type === 'error') {
      msgs.append(el('div', 'msg error', m.message));
    }
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || $('#app').hidden) return;
  if (!ws || ws.readyState > 1) connect();
  if (view === 'notes') { loadNotes(); pollNote(); }
});

// ---------- Composer ----------
const promptEl = $('#prompt');
const coarse = matchMedia('(pointer: coarse)').matches;

function autosize() { promptEl.style.height = 'auto'; promptEl.style.height = `${promptEl.scrollHeight}px`; }
promptEl.addEventListener('input', autosize);
promptEl.addEventListener('keydown', (e) => {
  if (e.isComposing || e.key !== 'Enter') return;
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); enqueue(); }
  else if (!e.shiftKey && !coarse) { e.preventDefault(); send(); }
});
$('#sendBtn').addEventListener('click', send);
$('#stopBtn').addEventListener('click', () => { if (queues[current]) { pausedQ.add(current); renderQueue(); } wsSend({ type: 'stop', sessionId: current }); });

function updateRunningUi() {
  const r = !!current && running.has(current);
  $('#sendBtn').hidden = r; $('#stopBtn').hidden = !r;
  renderQueue();
}

function buildMsg(text) {
  const local = ctx.find((c) => c.machine === 'local');
  return {
    type: 'send', sessionId: current, text: text || 'Siehe angehängte Dateien.',
    attachments: attachments.map((a) => a.path), cwd: local?.path || status.projectRoot, context: JSON.parse(JSON.stringify(ctx)), connectors: [...conns],
    model: opts.model, effort: opts.effort, fast: opts.fast, mode: opts.plan ? 'plan' : 'bypassPermissions',
  };
}
function clearComposer() {
  promptEl.value = ''; autosize();
  attachments.forEach((a) => a.thumb && URL.revokeObjectURL(a.thumb));
  attachments = []; renderAttachments();
  if (coarse) promptEl.blur();
}

// ---------- Queue (Strg/Cmd+Enter): prompts for a running chat, sent one by one when it is idle ----------
let queues = JSON.parse(store.get('cw.queues') || '{}'); // sessionId -> [{ qid, msg }]
const pausedQ = new Set();
const saveQueues = () => store.set('cw.queues', JSON.stringify(queues));
function enqueue() {
  const text = promptEl.value.trim();
  if (!text && !attachments.length) return;
  if (!current || !running.has(current)) return send();
  (queues[current] ||= []).push({ qid: Math.random().toString(36).slice(2), msg: buildMsg(text) });
  saveQueues(); clearComposer(); renderQueue();
}
function sendQueued(sid, qid) {
  const list = queues[sid] || [];
  const i = qid ? list.findIndex((x) => x.qid === qid) : 0;
  if (i < 0 || !list[i]) return;
  const [item] = list.splice(i, 1);
  if (!list.length) delete queues[sid];
  saveQueues(); pausedQ.delete(sid);
  if (!wsSend({ ...item.msg, sessionId: sid })) { (queues[sid] ||= []).unshift(item); saveQueues(); }
  renderQueue();
}
function drainQueues() {
  for (const sid of Object.keys(queues)) if (!running.has(sid) && !pausedQ.has(sid)) sendQueued(sid);
}
function renderQueue() {
  const box = $('#queueList'); const list = current ? queues[current] || [] : [];
  box.hidden = !list.length; box.replaceChildren();
  if (!list.length) return;
  box.append(el('div', 'q-head', `In der Warteschlange (${list.length})${pausedQ.has(current) ? ' · pausiert' : ''}`));
  for (const it of list) {
    const row = el('div', 'q-item');
    const t = el('span', 'q-text', it.msg.text); t.title = it.msg.text;
    const edit = el('button', 'q-btn', '✎'); edit.title = 'Ändern';
    edit.addEventListener('click', () => {
      const ta = el('textarea', 'q-edit'); ta.value = it.msg.text; ta.rows = 2;
      const done = () => { const v = ta.value.trim(); if (v) it.msg.text = v; saveQueues(); renderQueue(); };
      ta.addEventListener('blur', done);
      ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') { ta.value = it.msg.text; ta.blur(); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || !e.shiftKey)) { e.preventDefault(); ta.blur(); } });
      t.replaceWith(ta); edit.hidden = true; ta.focus();
    });
    const now = el('button', 'q-btn', '▶'); now.title = 'Jetzt senden'; now.hidden = running.has(current);
    now.addEventListener('click', () => sendQueued(current, it.qid));
    const del = el('button', 'q-btn', '✕'); del.title = 'Entfernen';
    del.addEventListener('click', () => { queues[current] = queues[current].filter((x) => x.qid !== it.qid); if (!queues[current].length) delete queues[current]; saveQueues(); renderQueue(); });
    row.append(t, edit, now, del); box.append(row);
  }
}

function send() {
  if (rec) rec.stop();
  const text = promptEl.value.trim();
  if (!text && !attachments.length) return;
  if (current && running.has(current)) return;
  pendingRef = current ? null : Math.random().toString(36).slice(2);
  pausedQ.delete(current);
  const ok = wsSend({ ...buildMsg(text), clientRef: pendingRef });
  if (!ok) { alertBox('Keine Verbindung zum Server. Versuch es in ein paar Sekunden nochmal.'); connect(); return; }
  clearComposer();
}

// + menu
$('#plusBtn').addEventListener('click', () => { renderMachineToggles(); toggleMenu($('#plusMenu')); });
for (const h of $$('#plusMenu .sub-head')) h.addEventListener('click', (e) => {
  e.stopPropagation();
  const sub = $(`#${h.dataset.sub}`), open = sub.hidden;
  sub.hidden = !open; h.setAttribute('aria-expanded', open);
  if (open) (h.dataset.sub === 'connToggles' ? renderConnToggles : renderMachineToggles)();
});

async function uploadFiles(files, dir) {
  const fd = new FormData(); files.forEach((f) => fd.append('files', f));
  return api('POST', dir ? `/api/upload?dir=${encodeURIComponent(dir)}` : '/api/upload', fd);
}
async function attachFiles(files) {
  closeMenus();
  if (!files.length) return;
  const chip = el('span', 'chip', `${files.length} Datei(en) werden hochgeladen …`); $('#attachList').append(chip);
  try {
    const r = await uploadFiles(files);
    r.files.forEach((f, i) => { if (/^image\//.test(files[i]?.type)) f.thumb = URL.createObjectURL(files[i]); });
    attachments.push(...r.files);
  } catch (err) { alertBox(`Upload fehlgeschlagen: ${err.message}`); }
  renderAttachments();
}
for (const id of ['#fileInput', '#imageInput']) $(id).addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; attachFiles(f); });
$('#chatView').addEventListener('dragover', (e) => e.preventDefault());
$('#chatView').addEventListener('drop', (e) => { e.preventDefault(); attachFiles([...e.dataTransfer.files]); });
promptEl.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); attachFiles(f); } });

function renderAttachments() {
  const box = $('#attachList'); box.replaceChildren();
  attachments.forEach((a, i) => {
    const c = el('span', 'chip');
    if (a.thumb) { const img = el('img'); img.src = a.thumb; img.alt = ''; c.append(img); } else c.append(icon('file'));
    c.append(el('span', '', a.name));
    const x = el('button'); x.append(icon('x')); x.setAttribute('aria-label', `${a.name} entfernen`);
    x.addEventListener('click', () => { attachments.splice(i, 1); renderAttachments(); });
    c.append(x); box.append(c);
  });
}

// context: machines + folders the next messages refer to
function ctxLabel(c) {
  if (c.machine === 'local') return c.path === status.projectRoot ? 'Projekte' : c.path.replace(`${status.projectRoot}/`, '');
  if (isPc(c.machine)) return c.path ? `${machineName(c.machine)}: ${c.path.split('/').slice(-2).join('/')}` : machineName(c.machine);
  return c.path ? `${c.machine}: ${c.path}` : c.machine;
}
function setCtx(next) { ctx = next; store.set('cw.ctx', JSON.stringify(ctx)); renderCtx(); }
function renderCtx() {
  const box = $('#ctxList'); box.replaceChildren();
  ctx.forEach((c, i) => {
    const chip = el('span', 'chip ctx');
    chip.append(icon(c.machine === 'local' ? 'folder' : isPc(c.machine) ? 'pc' : 'server'), el('span', '', ctxLabel(c)));
    chip.title = c.machine === 'local' ? c.path : isPc(c.machine) ? `PC ${machineName(c.machine)} – ${c.path || 'freigegebene Ordner'}${pcOf(c.machine)?.online ? '' : ' (offline)'}` : `ssh ${c.machine} – ${c.path || 'Home-Verzeichnis'}`;
    const x = el('button'); x.append(icon('x')); x.setAttribute('aria-label', 'Entfernen');
    x.addEventListener('click', () => setCtx(ctx.filter((_, j) => j !== i)));
    chip.append(x); box.append(chip);
  });
  conns.forEach((n) => {
    const chip = el('span', 'chip ctx');
    chip.append(icon('plug'), el('span', '', n)); chip.title = `Konnektor: ${n}`;
    const x = el('button'); x.append(icon('x')); x.setAttribute('aria-label', 'Entfernen');
    x.addEventListener('click', () => setConns(conns.filter((m) => m !== n)));
    chip.append(x); box.append(chip);
  });
}
function addCtx(c) {
  let next = ctx.filter((x) => !(x.machine === c.machine && (c.machine === 'local' || x.path === c.path || !x.path)));
  next.push(c); setCtx(next);
}
function renderMachineToggles() {
  const box = $('#machineToggles'); box.replaceChildren();
  for (const p of pcs) {
    const m = `pc:${p.id}`; const on = ctx.some((c) => c.machine === m);
    const b = el('button', on ? 'sel' : ''); b.append(icon('pc'), el('span', '', `${p.name}${p.online ? '' : ' (offline)'}`));
    b.addEventListener('click', () => { if (on) setCtx(ctx.filter((c) => c.machine !== m)); else openPicker(m); renderMachineToggles(); });
    box.append(b);
  }
  if (!hosts.length) {
    const b = el('button'); b.append(icon('plus'), el('span', '', 'Maschine verbinden …'));
    b.addEventListener('click', () => { closeMenus(); showView('hosts'); });
    box.append(b); return;
  }
  for (const h of hosts) {
    const on = ctx.some((c) => c.machine === h.alias);
    const b = el('button', on ? 'sel' : ''); b.append(icon('server'), el('span', '', h.alias));
    b.addEventListener('click', () => {
      setCtx(on ? ctx.filter((c) => c.machine !== h.alias) : [...ctx, { machine: h.alias, path: '' }]);
      renderMachineToggles();
    });
    box.append(b);
  }
}

// connectors the next messages should use
let conns = []; try { conns = JSON.parse(store.get('cw.conns', '[]')); } catch { /* none */ }
let connAvail = null;
function setConns(next) { conns = next; store.set('cw.conns', JSON.stringify(conns)); renderCtx(); }
async function renderConnToggles() {
  const box = $('#connToggles');
  if (!connAvail) {
    box.replaceChildren(el('p', 'menu-label', 'Lade …'));
    try { connAvail = (await api('GET', '/api/connectors')).items.filter((c) => c.ok); } catch { box.replaceChildren(el('p', 'menu-label', 'Nicht verfügbar')); return; }
  }
  if (!connAvail.length) { box.replaceChildren(el('p', 'menu-label', 'Keine verbunden')); return; }
  box.replaceChildren(...connAvail.map((c) => {
    const on = conns.includes(c.name);
    const b = el('button', on ? 'sel' : ''); b.append(icon('plug'), el('span', '', c.name));
    b.addEventListener('click', () => { setConns(on ? conns.filter((n) => n !== c.name) : [...conns, c.name]); renderConnToggles(); });
    return b;
  }));
}

// model / speed menu
const MODEL_NAMES = { '': 'Standard', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
const EFFORT_NAMES = { '': '', low: 'Niedrig', medium: 'Mittel', high: 'Hoch', xhigh: 'Sehr hoch', max: 'Max' };
// External models (OpenAI / Ollama), ids like "ollama:qwen3:27b".
let extModels = [];
const PROVIDER_NAMES = { openai: 'OpenAI', ollama: 'Ollama', pcollama: 'Ollama auf PC' };
const isExt = (m) => /^(openai|ollama|pcollama):/.test(m || '');
const modelName = (m) => MODEL_NAMES[m] ?? extModels.find((x) => x.id === m)?.name ?? (isExt(m) ? m.slice(m.indexOf(':') + 1).replace(/^[a-f0-9]{16}\//, '') : m);
async function loadExtModels() {
  let r; try { r = await api('GET', '/api/llm/models'); } catch { return null; }
  extModels = r.models;
  const box = $('#extModels');
  box.replaceChildren(...extModels.map((x) => {
    const b = el('button'); b.dataset.v = x.id;
    const sp = el('span'); sp.append(el('b', '', x.name), el('small', '', PROVIDER_NAMES[x.provider]));
    b.append(sp); return b;
  }));
  $('#extModelsWrap').hidden = !extModels.length;
  const sel = $('#prefModel');
  for (const o of [...sel.options]) if (isExt(o.value)) o.remove();
  for (const x of extModels) sel.append(new Option(`${x.name} (${PROVIDER_NAMES[x.provider]})`, x.id));
  sel.value = opts.model;
  renderOpts();
  return r;
}
$('#extModels').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { opts.model = b.dataset.v; renderOpts(); } });

function renderOpts() {
  for (const b of $$('[data-group="model"] button')) b.classList.toggle('sel', b.dataset.v === opts.model);
  for (const b of $$('[data-group="effort"] button')) b.classList.toggle('sel', b.dataset.v === opts.effort);
  $('#fastToggle').classList.toggle('on', opts.fast);
  $('#planToggle').classList.toggle('on', opts.plan);
  const parts = [modelName(opts.model)];
  if (opts.effort) parts.push(EFFORT_NAMES[opts.effort]);
  if (opts.fast) parts.push('⚡');
  if (opts.plan) parts.push('Plan');
  $('#modelSummary').textContent = parts.join(' · ');
  store.set('cw.opts', JSON.stringify(opts));
}
$('#modelBtn').addEventListener('click', () => toggleMenu($('#modelMenu')));
for (const b of $$('[data-group="model"] button')) b.addEventListener('click', () => { opts.model = b.dataset.v; renderOpts(); });
for (const b of $$('[data-group="effort"] button')) b.addEventListener('click', () => { opts.effort = b.dataset.v; renderOpts(); });
$('#fastToggle').addEventListener('click', () => { opts.fast = !opts.fast; renderOpts(); });
$('#planToggle').addEventListener('click', () => { opts.plan = !opts.plan; renderOpts(); });

// ---------- Voice: dictation + read aloud ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
if (!SR) $('#micBtn').hidden = true;
$('#micBtn').addEventListener('click', () => {
  if (rec) { rec.stop(); return; }
  const r = new SR();
  r.lang = 'de-DE'; r.interimResults = true; r.continuous = true;
  const base = promptEl.value ? `${promptEl.value.replace(/\s*$/, '')} ` : '';
  let finalText = '';
  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalText += e.results[i][0].transcript; else interim += e.results[i][0].transcript;
    }
    promptEl.value = base + finalText + interim; autosize();
  };
  r.onerror = (e) => { if (e.error === 'not-allowed') alertBox('Der Browser hat den Mikrofonzugriff verweigert. Erlaube ihn in den Website-Einstellungen.'); };
  r.onend = () => { rec = null; $('#micBtn').classList.remove('rec'); };
  try { r.start(); rec = r; $('#micBtn').classList.add('rec'); } catch (err) { alertBox(err.message); }
});

let speaking = null;
function speak(text, btn) {
  if (!('speechSynthesis' in window)) return alertBox('Vorlesen wird von diesem Browser nicht unterstützt.');
  speechSynthesis.cancel();
  if (speaking === btn) { speaking = null; btn.classList.remove('on'); return; }
  $$('.msg-actions .on').forEach((b) => b.classList.remove('on'));
  const plain = DOMPurify.sanitize(marked.parse(text), { ALLOWED_TAGS: [] }).replace(/\s+/g, ' ');
  const u = new SpeechSynthesisUtterance(plain); u.lang = 'de-DE';
  u.onend = () => { btn.classList.remove('on'); speaking = null; };
  speaking = btn; btn.classList.add('on'); speechSynthesis.speak(u);
}

// ---------- Folder picker (local project folders + machines) ----------
const pick = { machine: 'local', path: '', root: '/' };
function openPicker(machine = 'local', path = '') {
  closeMenus();
  pick.machine = machine; pick.path = path;
  renderPickerMachines();
  if (pcs.length) refreshPcs().then(renderPickerMachines);
  loadPicker(path);
  $('#picker').showModal();
}
$('#pickFolder').addEventListener('click', () => openPicker(ctx.find((c) => c.machine !== 'local')?.machine || 'local'));
$('#pickerClose').addEventListener('click', () => $('#picker').close());
function renderPickerMachines() {
  const box = $('#pickerMachines'); box.replaceChildren();
  for (const m of [{ alias: 'local', label: 'Projekte (dieser Server)' }, ...pcs.map((p) => ({ alias: `pc:${p.id}`, label: `${p.name}${p.online ? '' : ' (offline)'}` })), ...hosts.map((h) => ({ alias: h.alias, label: h.alias }))]) {
    const b = el('button', m.alias === pick.machine ? 'sel' : ''); b.append(icon(m.alias === 'local' ? 'home' : isPc(m.alias) ? 'pc' : 'server'), m.label);
    b.addEventListener('click', () => { pick.machine = m.alias; renderPickerMachines(); loadPicker(''); });
    box.append(b);
  }
}
function crumbs(nav, root, p, go, rootLabel) {
  nav.replaceChildren();
  const rootBtn = el('button'); rootBtn.append(icon(root === '/' ? 'server' : 'home'), rootLabel); rootBtn.addEventListener('click', () => go(root)); nav.append(rootBtn);
  const rel = p.startsWith(root) ? p.slice(root.length) : p;
  let acc = root.replace(/\/$/, '');
  for (const part of rel.split('/').filter(Boolean)) {
    acc += `/${part}`; const target = acc;
    nav.append(el('span', 'sep', '/'));
    const b = el('button', '', part); b.addEventListener('click', () => go(target)); nav.append(b);
  }
}
async function loadPicker(p) {
  const ul = $('#pickerList'); ul.replaceChildren(el('li', 'empty-li', 'Lädt …'));
  $('#pickerMkdir').hidden = pick.machine !== 'local';
  try {
    const r = await api('GET', `/api/tree?machine=${encodeURIComponent(pick.machine)}&path=${encodeURIComponent(p)}`);
    pick.path = r.path; pick.root = r.root;
    crumbs($('#pickerCrumbs'), r.root, r.path, loadPicker, r.rootLabel || machineName(pick.machine));
    ul.replaceChildren();
    if (r.path !== r.root || r.up != null) {
      const up = el('li', 'dir'); up.append(icon('back'), el('span', 'txt', r.path === r.root ? 'Alle freigegebenen Ordner' : 'Übergeordneter Ordner'));
      up.addEventListener('click', () => loadPicker(r.path === r.root ? r.up : (r.path.replace(/\/[^/]+\/?$/, '') || '/'))); ul.append(up);
    }
    r.dirs.forEach((d, i) => {
      const li = el('li', 'dir'); li.append(icon('folder'), el('span', 'txt', d), icon('chev'));
      li.addEventListener('click', () => loadPicker(r.dirPaths ? r.dirPaths[i] : `${r.path.replace(/\/$/, '')}/${d}`)); ul.append(li);
    });
    $('#pickerUse').disabled = !r.path;
    if (!r.dirs.length) ul.append(el('li', 'empty-li', r.files ? `Keine Unterordner · ${r.files} Datei(en)` : 'Leerer Ordner'));
    $('#pickerUse').textContent = !r.path ? 'Ordner wählen' : `„${r.path === r.root && pick.machine === 'local' ? 'Projekte' : r.path.split('/').pop() || '/'}“ verwenden`;
  } catch (e) { ul.replaceChildren(el('li', 'empty-li', e.message)); }
}
$('#pickerUse').addEventListener('click', () => { addCtx({ machine: pick.machine, path: pick.path }); $('#picker').close(); promptEl.focus(); });
$('#pickerMkdir').addEventListener('click', async () => {
  const name = prompt('Name des neuen Ordners:'); if (!name) return;
  try { const r = await api('POST', '/api/fs/mkdir', { parent: pick.path, name }); loadPicker(r.path); } catch (e) { alertBox(e.message); }
});

// ---------- Notes ----------
let notes = [];
let note = null;
let noteTimer = null;
const noteText = $('#noteText');
const notePane = $('.note-pane');
function noteState(text) { $('#noteStatus').textContent = text; }

async function loadNotes() {
  try { notes = await api('GET', '/api/notes'); } catch { return; }
  renderNoteList();
  if (!note) {
    notePane.classList.add('empty-state');
    const last = store.get('cw.note', '');
    if (last && notes.some((n) => n.id === last) && !isNarrow()) openNote(last);
  }
}
function renderNoteList() {
  const q = $('#noteSearch').value.trim().toLowerCase();
  const ul = $('#noteList'); ul.replaceChildren();
  for (const n of notes.filter((x) => !q || `${x.title} ${x.preview}`.toLowerCase().includes(q))) {
    const li = el('li', n.id === note?.id ? 'active' : '');
    const txt = el('div', 'txt'); const t = el('span', 't');
    if (n.pinned) { const p = icon('pin'); p.classList.add('pin-mark'); t.append(p); }
    t.append(n.title);
    txt.append(t, el('span', 's', `${fmtTime(n.mtime)} · ${n.preview || 'Leer'}`));
    li.append(txt); li.addEventListener('click', () => openNote(n.id)); ul.append(li);
  }
  if (!ul.children.length) ul.append(el('li', 'empty-li', q ? 'Keine Treffer' : 'Noch keine Notizen'));
}
$('#noteSearch').addEventListener('input', renderNoteList);

async function openNote(id) {
  await flushNote();
  try {
    const n = await api('GET', `/api/notes/${encodeURIComponent(id)}`);
    note = { id, mtime: n.mtime, path: n.path, dirty: false };
    noteText.value = n.content; store.set('cw.note', id);
    notePane.classList.remove('empty-state'); $('#notesView').classList.add('editing');
    $('#noteConflict').hidden = true; setPreview(false); updatePinBtn();
    noteState(`Geändert ${fmtTime(n.mtime)}`); renderNoteList();
  } catch (e) { alertBox(e.message); }
}
function setPreview(on) {
  $('#notePreview').hidden = !on; noteText.hidden = on; $('#notePreviewBtn').classList.toggle('on', on);
  if (on) md($('#notePreview'), noteText.value);
}
$('#notePreviewBtn').addEventListener('click', () => setPreview($('#notePreview').hidden));
noteText.addEventListener('input', () => {
  if (!note) return;
  note.dirty = true; noteState('Nicht gespeichert');
  clearTimeout(noteTimer); noteTimer = setTimeout(() => saveNote(), 800);
});
async function saveNote(force = false) {
  if (!note) return;
  clearTimeout(noteTimer);
  const n = note; const content = noteText.value;
  noteState('Speichert …');
  try {
    const r = await api('PUT', `/api/notes/${encodeURIComponent(n.id)}`, { content, baseMtime: n.mtime, force });
    n.mtime = r.mtime;
    if (noteText.value === content) n.dirty = false;
    noteState('Gespeichert'); $('#noteConflict').hidden = true;
    const li = notes.find((x) => x.id === n.id);
    if (li) {
      const lines = content.split('\n').filter((l) => l.trim());
      li.title = (lines[0] || n.id).replace(/^#+\s*/, ''); li.preview = lines.slice(1).join(' ').replace(/[#*_`>[\]]/g, '').slice(0, 140); li.mtime = r.mtime; renderNoteList();
    }
  } catch (e) {
    if (e.status === 409) { n.conflict = e.data; $('#noteConflict').hidden = false; noteState('Konflikt'); } else noteState(`Nicht gespeichert: ${e.message}`);
  }
}
async function flushNote() { if (note?.dirty && !note.conflict) await saveNote(); }
$('#noteReload').addEventListener('click', () => {
  if (!note?.conflict) return;
  noteText.value = note.conflict.content; note.mtime = note.conflict.mtime; note.conflict = null; note.dirty = false;
  $('#noteConflict').hidden = true; noteState('Neue Fassung geladen');
});
$('#noteForce').addEventListener('click', () => { if (note) { note.conflict = null; saveNote(true); } });
async function pollNote() {
  if (view !== 'notes' || !note || note.dirty || document.hidden) return;
  try {
    const n = await api('GET', `/api/notes/${encodeURIComponent(note.id)}`);
    if (Math.abs(n.mtime - note.mtime) > 1 && !note.dirty) {
      noteText.value = n.content; note.mtime = n.mtime;
      if (!$('#notePreview').hidden) md($('#notePreview'), n.content);
      noteState(`Aktualisiert ${fmtTime(n.mtime)}`); updatePinBtn(); loadNotes();
    }
  } catch { /* deleted */ }
}
setInterval(pollNote, 6000);
$('#noteNew').addEventListener('click', async () => {
  try {
    const r = await api('POST', '/api/notes', { content: '# Neue Notiz\n\n' });
    await loadNotes(); await openNote(r.id);
    noteText.focus(); noteText.setSelectionRange(2, 13);
  } catch (e) { alertBox(e.message); }
});
$('#noteBack').addEventListener('click', async () => { await flushNote(); $('#notesView').classList.remove('editing'); loadNotes(); });
$('#noteDel').addEventListener('click', async () => {
  if (!note || !confirm('Diese Notiz endgültig löschen?')) return;
  await api('DELETE', `/api/notes/${encodeURIComponent(note.id)}`).catch(() => {});
  note = null; noteText.value = ''; $('#notesView').classList.remove('editing'); notePane.classList.add('empty-state'); loadNotes();
});
const PIN = '<!-- pin -->';
function updatePinBtn() { $('#notePin').classList.toggle('on', noteText.value.includes(PIN)); }
$('#notePin').addEventListener('click', () => {
  if (!note) return;
  noteText.value = noteText.value.includes(PIN) ? noteText.value.replace(/\n?<!-- pin -->\n?/, '\n') : `${noteText.value.replace(/\s*$/, '')}\n\n${PIN}\n`;
  updatePinBtn(); note.dirty = true; saveNote().then(loadNotes);
});
$('#noteAsk').addEventListener('click', async () => {
  if (!note) return;
  await flushNote();
  const p = note.path;
  newChat();
  promptEl.value = `Zu meiner Notiz \`${p}\`: `; autosize(); promptEl.focus();
});
window.addEventListener('beforeunload', () => { if (note?.dirty) saveNote(); });

$('#projChip').addEventListener('click', () => { const p = $('#projChip').textContent.replace('📁 ', ''); showView('files'); loadFs(`${status.projectRoot}/${p}`.replace(/\/+/g, '/')).then(() => { fsProject = p; renderFsChats(); }); });

// ---------- Project files (/home/project only) ----------
let fsPath = '';
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
async function loadFs(p) {
  const ul = $('#fsList');
  try {
    const r = await api('GET', `/api/fs?path=${encodeURIComponent(p)}`);
    fsPath = r.path;
    crumbs($('#crumbs'), r.root, r.path, loadFs, 'Projekte');
    ul.replaceChildren();
    for (const it of r.items.filter((x) => !x.name.startsWith('.'))) {
      const full = `${r.path.replace(/\/$/, '')}/${it.name}`;
      const li = el('li', it.dir ? 'dir' : '');
      const txt = el('div', 'txt'); txt.append(el('span', 't', it.name), el('span', 's', it.dir ? fmtTime(it.mtime) : `${fmtSize(it.size)} · ${fmtTime(it.mtime)}`));
      li.append(icon(it.dir ? 'folder' : 'file'), txt);
      const n = it.dir && r.path === r.root ? sessions.filter((x) => !x.archived && x.project === it.name).length : 0;
      if (n) li.append(el('span', 'badge', `${n} Chat${n > 1 ? 's' : ''}`));
      const g = it.dir && r.path === r.root && gitLocal.find((x) => x.name === it.name);
      if (g) { const b = el('span', `badge gh-badge${g.behind ? ' bad' : ''}`); b.append(icon('git'), document.createTextNode(` ${g.branch || 'git'}${g.dirty ? ' •' : ''}${g.behind ? ` ↓${g.behind}` : ''}${g.ahead ? ` ↑${g.ahead}` : ''}`)); b.title = g.origin; li.append(b); }
      if (it.dir) li.append(icon('chev'));
      const rm = el('button', 'sess-more', '🗑'); rm.title = 'Löschen'; rm.setAttribute('aria-label', `${it.name} löschen`);
      rm.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(it.dir ? `Ordner „${it.name}“ mit allem Inhalt endgültig löschen?` : `Datei „${it.name}“ endgültig löschen?`)) return;
        try { await api('DELETE', `/api/fs?path=${encodeURIComponent(full)}`); } catch (err) { return alertBox(err.message); }
        loadFs(r.path); loadSessions();
      });
      if (!(r.path === r.root && ['notizen', 'uploads'].includes(it.name))) li.append(rm);
      li.addEventListener('click', () => (it.dir ? loadFs(full) : download(full)));
      ul.append(li);
    }
    if (r.path === r.root) {
      const have = new Set(r.items.map((x) => x.name));
      for (const name of [...new Set(sessions.filter((x) => !x.archived && x.project && !have.has(x.project)).map((x) => x.project))]) {
        const li = el('li', 'dir'); const txt = el('div', 'txt'); txt.append(el('span', 't', name), el('span', 's', 'Projekt nur mit Chats'));
        const n = sessions.filter((x) => !x.archived && x.project === name).length;
        li.append(icon('folder'), txt, el('span', 'badge', `${n} Chat${n > 1 ? 's' : ''}`));
        li.addEventListener('click', () => { fsProject = name; renderFsChats(); });
        ul.append(li);
      }
    }
    fsProject = projectOfPath(r.path, r.root);
    $('#fsGitPull').hidden = !gitLocal.some((x) => x.name === fsProject);
    renderFsChats();
    if (!ul.children.length) ul.append(el('li', 'empty-li', 'Dieser Ordner ist leer. Lege einen Ordner an oder lade Dateien hoch.'));
  } catch (e) { alertBox(e.message); }
}
let fsProject = '';
const projectOfPath = (p, root) => { const rel = p.slice(root.length).replace(/^\/+/, ''); return rel ? rel.split('/')[0] : ''; };
function renderFsChats() {
  const box = $('#fsChatsBox'), ul = $('#fsChats');
  const list = fsProject ? sessions.filter((s) => s.project === fsProject) : [];
  box.hidden = !list.length; ul.replaceChildren();
  for (const s of list) {
    const li = el('li', ''); const txt = el('div', 'txt');
    txt.append(el('span', 't', s.title), el('span', 's', fmtTime(s.updated) + (s.archived ? ' · archiviert' : '')));
    li.append(icon('chat'), txt, icon('chev'));
    li.addEventListener('click', () => { showView('chat'); openSession(s.id); });
    ul.append(li);
  }
}
function download(p) { window.open(`/api/fs/download?path=${encodeURIComponent(p)}`, '_blank'); }
async function openPath(p) {
  try { await api('GET', `/api/fs?path=${encodeURIComponent(p)}`); showView('files'); loadFs(p); } catch { download(p); }
}
$('#fsMkdir').addEventListener('click', async () => {
  const name = prompt('Name des neuen Ordners:'); if (!name) return;
  try { const r = await api('POST', '/api/fs/mkdir', { parent: fsPath, name }); loadFs(r.path); } catch (e) { alertBox(e.message); }
});
$('#fsUseCwd').addEventListener('click', () => { addCtx({ machine: 'local', path: fsPath }); showView('chat'); });
$('#fsUpload').addEventListener('change', async (e) => {
  const f = [...e.target.files]; e.target.value = '';
  try { await uploadFiles(f, fsPath); loadFs(fsPath); } catch (err) { alertBox(err.message); }
});
$('#filesView').addEventListener('dragover', (e) => e.preventDefault());
$('#filesView').addEventListener('drop', async (e) => {
  e.preventDefault();
  try { await uploadFiles([...e.dataTransfer.files], fsPath); loadFs(fsPath); } catch (err) { alertBox(err.message); }
});

// ---------- GitHub ----------
let gh = {}, ghRepos = [], gitLocal = [], ghLoaded = false;
const ghBusy = (b, on, txt) => { b.disabled = on; if (txt) b.textContent = txt; };
async function refreshGitLocal() { try { gitLocal = (await api('GET', '/api/github/local')).repos; } catch { gitLocal = []; } }
function ghRender() {
  $('#ghConnect').hidden = !!gh.connected; $('#ghMain').hidden = !gh.connected; $('#ghFilterWrap').hidden = !gh.connected;
  $('#ghWho').textContent = gh.connected ? `Verbunden als ${gh.name ? `${gh.name} (@${gh.login})` : `@${gh.login}`}` : '';
  $('#ghAutoClone').classList.toggle('on', !!gh.autoClone); $('#ghAutoPull').classList.toggle('on', !!gh.autoPull);
  $('#ghInterval').value = String(gh.intervalMin || 30);
  $('#ghLast').textContent = gh.lastSync ? `Letzte Synchronisierung: ${fmtTime(gh.lastSync)}${gh.lastLog?.length ? ` · ${gh.lastLog.join(' · ')}` : ' · nichts Neues'}` : '';
  const ul = $('#ghList'); ul.replaceChildren();
  if (!gh.connected) { ul.append(el('li', 'empty-li', 'Öffentliche Repos kannst du auch ohne Verbindung oben per URL hinzufügen.')); return; }
  const q = $('#ghFilter').value.trim().toLowerCase();
  const list = ghRepos.filter((r) => !q || r.full.toLowerCase().includes(q) || r.desc.toLowerCase().includes(q));
  if (!list.length) ul.append(el('li', 'empty-li', ghRepos.length ? 'Kein Treffer.' : ghLoaded ? 'Keine Repos gefunden.' : 'Lade Repos …'));
  for (const r of list) {
    const li = el('li', 'gh-repo'); const txt = el('div', 'txt');
    txt.append(el('span', 't', r.full), el('span', 's', [r.private ? '🔒 privat' : 'öffentlich', r.lang, r.fork ? 'Fork' : '', r.archived ? 'archiviert' : '', fmtTime(r.updated)].filter(Boolean).join(' · ') + (r.desc ? ` — ${r.desc}` : '')));
    li.append(icon('git'), txt);
    if (r.local) {
      const open = el('button', 'btn ghost small', 'Öffnen');
      open.addEventListener('click', () => { $('#ghDlg').close(); showView('files'); loadFs(`${status.projectRoot}/${r.local}`); });
      li.append(el('span', 'badge ok', 'Eingebunden'), open);
    } else {
      const add = el('button', 'btn primary small', 'Hinzufügen');
      add.addEventListener('click', () => ghClone(r.full, add));
      li.append(add);
    }
    ul.append(li);
  }
}
async function ghLoad() {
  try { gh = await api('GET', '/api/github'); } catch (e) { return alertBox(e.message); }
  ghRender();
  if (gh.connected) { ghLoaded = false; try { ghRepos = (await api('GET', '/api/github/repos')).repos; } catch (e) { ghRepos = []; alertBox(e.message); } ghLoaded = true; ghRender(); }
}
async function ghClone(repo, btn) {
  const old = btn.textContent; ghBusy(btn, true, 'Klone …');
  try {
    const r = await api('POST', '/api/github/clone', { repo });
    const hit = ghRepos.find((x) => x.full.toLowerCase() === String(repo).toLowerCase()); if (hit) hit.local = r.name;
    ghRender(); await refreshGitLocal(); if (view === 'files') loadFs(fsPath || status.projectRoot);
    if (btn.id === 'ghUrlAdd') { $('#ghUrl').value = ''; $('#ghDlg').close(); showView('files'); loadFs(r.path); }
  } catch (e) { alertBox(e.message); } finally { ghBusy(btn, false, old); }
}
const ghPut = async (b) => { try { gh = await api('PUT', '/api/github', b); ghRender(); } catch (e) { alertBox(e.message); } };
$('#fsGithub').addEventListener('click', () => { $('#ghDlg').showModal(); ghRepos = []; ghLoad(); });
$('#ghClose').addEventListener('click', () => $('#ghDlg').close());
$('#ghSaveToken').addEventListener('click', async (e) => {
  const token = $('#ghToken').value.trim(); if (!token) return;
  ghBusy(e.target, true, 'Prüfe …'); await ghPut({ token }); ghBusy(e.target, false, 'Verbinden'); $('#ghToken').value = '';
  if (gh.connected) ghLoad();
});
$('#ghLogout').addEventListener('click', async () => {
  if (!confirm('GitHub-Verbindung trennen? Bereits geklonte Projekte bleiben erhalten.')) return;
  try { gh = await api('DELETE', '/api/github'); ghRepos = []; ghRender(); } catch (e) { alertBox(e.message); }
});
$('#ghAutoClone').addEventListener('click', () => ghPut({ autoClone: !gh.autoClone }));
$('#ghAutoPull').addEventListener('click', (e) => { if (e.target.closest('select')) return; ghPut({ autoPull: !gh.autoPull }); });
$('#ghInterval').addEventListener('click', (e) => e.stopPropagation());
$('#ghInterval').addEventListener('change', (e) => ghPut({ intervalMin: +e.target.value }));
$('#ghSync').addEventListener('click', async (e) => {
  ghBusy(e.target, true, 'Synchronisiere …');
  try { gh = await api('POST', '/api/github/sync'); await ghLoad(); if (view === 'files') loadFs(fsPath || status.projectRoot); } catch (err) { alertBox(err.message); }
  ghBusy(e.target, false, 'Jetzt synchronisieren');
});
$('#ghFilter').addEventListener('input', ghRender);
$('#ghUrlAdd').addEventListener('click', (e) => { const v = $('#ghUrl').value.trim(); if (v) ghClone(v, e.target); });
$('#ghUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#ghUrlAdd').click(); } });
$('#fsGitPull').addEventListener('click', async (e) => {
  const name = projectOfPath(fsPath, status.projectRoot); ghBusy(e.target, true);
  try { const r = await api('POST', '/api/github/pull', { name }); alertBox(r.out || 'Bereits aktuell.'); loadFs(fsPath); refreshGitLocal(); } catch (err) { alertBox(err.message); }
  ghBusy(e.target, false);
});

// ---------- Machines ----------
async function refreshHosts() { try { hosts = (await api('GET', '/api/hosts')).hosts; } catch { /* ignore */ } }
async function refreshPcs() { try { pcs = (await api('GET', '/api/pcs')).pcs; } catch { /* ignore */ } }
const MODE_LABEL = { read: 'lesen', ask: 'nachfragen', full: 'voll' };
async function loadPcs() {
  await refreshPcs();
  const ul = $('#pcList'); ul.replaceChildren();
  for (const p of pcs) {
    const li = el('li', 'host-li');
    const txt = el('div', 'txt');
    const folders = p.folders.map((f) => `${f.name || f.path.split('/').pop()} (${MODE_LABEL[f.mode] || f.mode})`).join(', ');
    txt.append(el('span', 't', p.name), el('span', 's', `${p.os || 'Desktop'}${p.version ? ` · App ${p.version}` : ''}${p.ollama?.models?.length ? ` · Ollama: ${p.ollama.models.length} Modell(e)` : ''}${folders ? ` · ${folders}` : ' · noch keine Ordner freigegeben'}`));
    const badge = el('span', `badge ${p.online ? (p.paused ? 'bad' : 'ok') : ''}`, p.online ? (p.paused ? 'pausiert' : 'online') : `offline${p.lastSeen ? ` seit ${new Date(p.lastSeen).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}` : ''}`);
    const act = el('div', 'actions');
    const browse = el('button', 'btn ghost small', 'Ordner ansehen');
    browse.disabled = !p.online;
    browse.addEventListener('click', () => openPicker(`pc:${p.id}`));
    const ren = el('button', 'btn ghost small', 'Umbenennen');
    ren.addEventListener('click', async () => {
      const name = prompt('Neuer Name für den PC:', p.name); if (!name) return;
      await api('PUT', `/api/pcs/${p.id}`, { name }).catch((e) => alertBox(e.message)); loadPcs();
    });
    const del = el('button', 'btn ghost small danger', 'Entfernen');
    del.addEventListener('click', async () => {
      if (!confirm(`${p.name} entkoppeln? Die Desktop-App verliert den Zugang und muss neu gekoppelt werden.`)) return;
      await api('DELETE', `/api/pcs/${p.id}`).catch((e) => alertBox(e.message));
      setCtx(ctx.filter((c) => c.machine !== `pc:${p.id}`)); loadPcs();
    });
    act.append(browse, ren, del);
    li.append(icon('pc'), txt, badge, act); ul.append(li);
  }
  ul.hidden = !pcs.length;
}
$('#pcPair').addEventListener('click', async () => {
  const box = $('#pcPairBox');
  try {
    const r = await api('POST', '/api/pcs/pair');
    box.replaceChildren(
      el('p', '', 'In der Desktop-App eingeben:'),
      el('div', 'pc-code', r.code),
      el('p', 'muted small', `Server-Adresse: ${location.origin} · gültig ${Math.round(r.expiresIn / 60)} Minuten, nur einmal verwendbar.`));
    box.hidden = false;
    const t0 = pcs.length;
    const iv = setInterval(async () => {
      await refreshPcs();
      if (pcs.length > t0 || box.hidden) { clearInterval(iv); box.hidden = true; loadPcs(); }
    }, 3000);
    setTimeout(() => clearInterval(iv), r.expiresIn * 1000);
  } catch (e) { alertBox(e.message); }
});
async function loadHosts() {
  loadPcs();
  await refreshHosts();
  const ul = $('#hostList'); ul.replaceChildren();
  for (const h of hosts) {
    const li = el('li', 'host-li');
    const txt = el('div', 'txt'); txt.append(el('span', 't', h.alias), el('span', 's', `${h.user}@${h.host}:${h.port}${h.note ? ` · ${h.note}` : ''}`));
    const badge = el('span', 'badge', 'eigener Schlüssel');
    const act = el('div', 'actions');
    const test = el('button', 'btn ghost small', 'Testen');
    test.addEventListener('click', async () => {
      test.disabled = true; test.textContent = 'Teste …';
      const t = await api('POST', `/api/hosts/${encodeURIComponent(h.alias)}/test`).catch((e) => ({ ok: false, out: e.message }));
      test.disabled = false; test.textContent = 'Testen';
      badge.textContent = t.ok ? 'erreichbar' : 'nicht erreichbar'; badge.className = `badge ${t.ok ? 'ok' : 'bad'}`;
      if (!t.ok) alertBox(t.out);
    });
    const browse = el('button', 'btn ghost small', 'Ordner ansehen');
    browse.addEventListener('click', () => openPicker(h.alias));
    const del = el('button', 'btn ghost small', 'Entfernen');
    del.addEventListener('click', async () => {
      if (!confirm(`${h.alias} entfernen? Der Schlüssel wird auf dem Rechner wieder ausgetragen und hier gelöscht.`)) return;
      await api('DELETE', `/api/hosts/${encodeURIComponent(h.alias)}`).catch((e) => alertBox(e.message));
      setCtx(ctx.filter((c) => c.machine !== h.alias)); loadHosts();
    });
    const term = el('button', 'btn secondary small', 'Terminal');
    term.addEventListener('click', () => window.SysUI?.openTerminal(`host:${h.alias}`, h.alias));
    const keyBtn = el('button', 'btn ghost small', 'SSH-Schlüssel');
    keyBtn.addEventListener('click', () => window.SysUI?.keyExport(h.alias));
    const agentBtn = el('button', 'btn ghost small', 'Agent installieren');
    agentBtn.addEventListener('click', () => window.SysUI?.installViaSsh(h.alias, null));
    del.classList.add('danger');
    act.append(term, test, browse, keyBtn, agentBtn, del);
    li.append(icon('server'), txt, badge, act); ul.append(li);
  }
  ul.hidden = !hosts.length;
}
$('#hostForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#hostErr').textContent = '';
  const btn = $('#hostSubmit'); btn.disabled = true; btn.textContent = 'Verbinde und installiere Schlüssel …';
  try {
    const r = await api('POST', '/api/hosts', Object.fromEntries(new FormData(e.target)));
    e.target.reset(); await loadHosts();
    if (r.test && !r.test.ok) alertBox(`Schlüssel installiert, aber der Test schlug fehl:\n${r.test.out}`);
  } catch (err) { $('#hostErr').textContent = err.message; }
  btn.disabled = false; btn.textContent = 'Maschine verbinden';
});

// ---------- Login extras: password reset ----------
function loginPane(name) {
  for (const id of ['pinForm', 'loginForm', 'forgotForm', 'resetForm']) $(`#${id}`).hidden = id !== name;
}
const resetToken = () => (location.hash.match(/reset=([\w-]{20,})/) || [])[1] || '';
$('#forgotLink').addEventListener('click', () => { $('#forgotMsg').textContent = ''; loginPane('forgotForm'); });
for (const b of $$('[data-back-login]')) b.addEventListener('click', () => loginPane('loginForm'));
$('#forgotForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#forgotMsg'); msg.className = 'err';
  try {
    await api('POST', '/api/password/forgot', { username: new FormData(e.target).get('username') });
    msg.className = 'ok-msg'; msg.textContent = 'Falls ein passendes Konto existiert, ist eine Mail unterwegs.';
  } catch (err) { msg.textContent = err.message; }
});
$('#resetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target); const msg = $('#resetMsg'); msg.className = 'err'; msg.textContent = '';
  if (f.get('password') !== f.get('password2')) { msg.textContent = 'Die Passwörter stimmen nicht überein.'; return; }
  try {
    await api('POST', '/api/password/reset', { token: resetToken(), password: f.get('password') });
    history.replaceState(null, '', location.pathname); e.target.reset();
    loginPane('loginForm'); $('#loginErr').textContent = 'Passwort geändert. Bitte jetzt anmelden.';
  } catch (err) { msg.textContent = err.message; }
});

// ---------- Settings ----------
let setState = null;
const flash = (node, text, bad) => { node.textContent = text; node.className = `note-msg ${bad ? 'bad' : 'good'}`; };
const setSwitch = (btn, on) => btn.classList.toggle('on', !!on);
for (const id of ['updEnabled', 'notUpdFail', 'notUpdOk']) $(`#${id}`).addEventListener('click', (e) => e.currentTarget.classList.toggle('on'));
const fmtBytes = (n) => (n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
const fmtUp = (s) => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return `${d ? `${d} T ` : ''}${h} Std ${m} Min`; };
const fmtDate = (v) => { const t = new Date(v); return Number.isNaN(+t) ? '–' : t.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };

async function loadSettingsView() {
  claudeAuthLoad();
  const f = $('#setSmtp'), a = $('#setAccount');
  try {
    setState = await api('GET', '/api/settings');
  } catch (e) { alertBox(e.message); return; }
  const { settings: s, account } = setState;
  a.elements.email.value = account.email;
  for (const k of ['host', 'port', 'security', 'user', 'from', 'to']) f.elements[k].value = s.smtp[k] ?? '';
  f.elements.pass.value = ''; f.elements.pass.placeholder = s.smtp.passSet ? '•••••••• (gespeichert, leer = behalten)' : '';
  f.elements.baseUrl.value = s.baseUrl || location.origin;
  $('#updTime').value = s.update.time;
  setSwitch($('#updEnabled'), s.update.enabled); setSwitch($('#notUpdFail'), s.notify.updateFailure); setSwitch($('#notUpdOk'), s.notify.updateSuccess);
  $('#prefTheme').value = store.get('cw.theme', '');
  $('#prefModel').value = opts.model; $('#prefEffort').value = opts.effort;
  loadSystem(); loadConnectors(); loadLlmConf();
}
async function loadLlmConf() {
  const f = $('#setLlm').elements;
  let c; try { c = await api('GET', '/api/llm/config'); } catch { return; }
  f.oaKey.value = ''; f.oaKey.placeholder = c.openai.keySet ? '•••••••• (gespeichert, leer = behalten)' : 'sk-…';
  f.oaUrl.value = c.openai.baseUrl; f.oaModels.value = c.openai.models;
  f.olUrl.value = c.ollama.baseUrl; f.olModels.value = c.ollama.models; f.olCtx.value = c.ollama.numCtx;
  setSwitch($('#llmWeb'), c.mcp?.web?.enabled);
}
$('#llmWeb').addEventListener('click', (e) => e.currentTarget.classList.toggle('on'));
async function saveLlm(extra = {}) {
  const form = $('#setLlm'), f = form.elements, m = form.querySelector('[data-msg]');
  try {
    await api('PUT', '/api/llm/config', {
      openai: { key: f.oaKey.value, baseUrl: f.oaUrl.value, models: f.oaModels.value, ...extra },
      ollama: { baseUrl: f.olUrl.value, models: f.olModels.value, numCtx: f.olCtx.value },
      mcp: { web: { enabled: $('#llmWeb').classList.contains('on') } },
    });
    await loadLlmConf(); flash(m, 'Gespeichert.'); return true;
  } catch (err) { flash(m, err.message, true); return false; }
}
$('#setLlm').addEventListener('submit', async (e) => { e.preventDefault(); if (await saveLlm()) loadExtModels(); });
$('#llmClearKey').addEventListener('click', async () => { if (confirm('OpenAI-Key löschen?') && await saveLlm({ clearKey: true })) loadExtModels(); });
$('#llmTest').addEventListener('click', async () => {
  const m = $('#setLlm [data-msg]');
  if (!(await saveLlm())) return;
  flash(m, 'Prüfe …');
  const r = await loadExtModels();
  if (!r) return flash(m, 'Fehler beim Abfragen.', true);
  const n = (p) => r.models.filter((x) => x.provider === p).length;
  const lines = [
    r.errors.ollama ? `Ollama: nicht erreichbar (${r.errors.ollama})` : `Ollama: ok, ${n('ollama')} Modelle`,
    !r.openaiReady ? 'OpenAI: kein Key' : r.errors.openai ? `OpenAI: Fehler (${r.errors.openai})` : `OpenAI: ok, ${n('openai')} Modelle`,
  ];
  flash(m, lines.join(' · '), !!(r.errors.ollama || r.errors.openai));
});
async function loadConnectors() {
  const dl = $('#connList');
  dl.replaceChildren(el('dt', '', ''), el('dd', '', 'Lade …'));
  let r; try { r = await api('GET', '/api/connectors'); } catch (e) { dl.replaceChildren(el('dd', '', e.message)); return; }
  dl.replaceChildren(...(r.items.length ? r.items.flatMap((c) => [el('dt', '', `${c.ok ? '✔' : '✘'} ${c.name}`), el('dd', '', `${c.state} · ${c.url}`)]) : [el('dd', '', 'Keine Konnektoren eingerichtet.')]));
}
$('#connReload').addEventListener('click', loadConnectors);
async function loadSystem() {
  const dl = $('#sysInfo');
  let i; try { i = await api('GET', '/api/system'); } catch { return; }
  const rows = [
    ['Rechner', `${i.hostname} · Kernel ${i.kernel}`],
    ['Laufzeit', fmtUp(i.uptime)],
    ['Last', `${i.load.map((x) => x.toFixed(2)).join(' / ')} (${i.cpus} Kerne)`],
    ['Speicher', `${fmtBytes(i.mem.total - i.mem.free)} von ${fmtBytes(i.mem.total)} belegt`],
    ['Festplatte', `${fmtBytes(i.disk.used)} von ${fmtBytes(i.disk.size)} belegt, ${fmtBytes(i.disk.avail)} frei`],
    ['Fehlerhafte Dienste', i.failedUnits.length ? i.failedUnits.join(', ') : 'keine'],
    ['Anstehende Updates', i.upgradable.length ? `${i.upgradable.length}: ${i.upgradable.slice(0, 12).join(', ')}${i.upgradable.length > 12 ? ' …' : ''}` : 'keine'],
    ['Neustart nötig', i.reboot ? 'ja' : 'nein'],
  ];
  dl.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
  const u = i.update, st = u.status;
  $('#updMsg').className = 'note-msg';
  $('#updMsg').textContent = [
    u.running ? 'Update läuft gerade …' : '',
    `Nächster Lauf: ${u.timerActive ? fmtDate(u.next) : 'Timer ist aus'}`,
    st ? `Letzter Lauf: ${fmtDate(st.end)} – ${st.ok ? 'erfolgreich' : 'FEHLGESCHLAGEN'}${st.rebootRequired ? ' (Neustart nötig)' : ''}` : 'Noch kein Lauf.',
  ].filter(Boolean).join(' · ');
  const log = $('#updLog'); log.hidden = !u.log; log.textContent = u.log;
}
$('#sysReload').addEventListener('click', loadSystem);

$('#setAccount').addEventListener('submit', async (e) => {
  e.preventDefault();
  const m = e.target.querySelector('[data-msg]');
  try { await api('PUT', '/api/account', { email: e.target.elements.email.value }); flash(m, 'Gespeichert.'); } catch (err) { flash(m, err.message, true); }
});
$('#setPwBtn').addEventListener('click', async () => {
  const f = $('#setAccount').elements, m = $('#setAccount [data-msg2]');
  try {
    await api('POST', '/api/account/password', { current: f.current.value, password: f.password.value });
    f.current.value = ''; f.password.value = ''; flash(m, 'Passwort geändert. Alle anderen Geräte wurden abgemeldet.');
  } catch (err) { flash(m, err.message, true); }
});
$('#setPinBtn').addEventListener('click', async () => {
  const f = $('#setAccount').elements, m = $('#setAccount [data-msg3]');
  try {
    await api('POST', '/api/account/pin', { current: f.currentPin.value, pin: f.newPin.value });
    f.currentPin.value = ''; f.newPin.value = ''; flash(m, 'PIN geändert.');
  } catch (err) { flash(m, err.message, true); }
});
$('#setLogoutAll').addEventListener('click', async () => {
  if (!confirm('Auf allen Geräten abmelden, auch auf diesem?')) return;
  await api('POST', '/api/account/logout-all').catch(() => {}); showLogin();
});

async function saveSmtp() {
  const form = $('#setSmtp'), f = form.elements, m = form.querySelector('[data-msg]');
  try {
    const r = await api('PUT', '/api/settings', {
      baseUrl: f.baseUrl.value,
      smtp: { host: f.host.value, port: f.port.value, security: f.security.value, user: f.user.value, pass: f.pass.value, from: f.from.value, to: f.to.value },
    });
    setState.settings = r.settings; f.pass.value = ''; f.pass.placeholder = r.settings.smtp.passSet ? '•••••••• (gespeichert, leer = behalten)' : '';
    flash(m, 'Gespeichert.'); return true;
  } catch (err) { flash(m, err.message, true); return false; }
}
$('#setSmtp').addEventListener('submit', (e) => { e.preventDefault(); saveSmtp(); });
$('#smtpTest').addEventListener('click', async () => {
  const m = $('#setSmtp [data-msg]');
  if (!(await saveSmtp())) return;
  flash(m, 'Sende …');
  try { const r = await api('POST', '/api/settings/smtp-test'); flash(m, `Test-Mail an ${r.to} gesendet.`); } catch (err) { flash(m, err.message, true); }
});

$('#updSave').addEventListener('click', async () => {
  const m = $('#updMsg');
  try {
    await api('PUT', '/api/settings', {
      update: { enabled: $('#updEnabled').classList.contains('on'), time: $('#updTime').value },
      notify: { updateFailure: $('#notUpdFail').classList.contains('on'), updateSuccess: $('#notUpdOk').classList.contains('on') },
    });
    await loadSystem(); flash(m, `Gespeichert. ${m.textContent}`);
  } catch (err) { flash(m, err.message, true); }
});
$('#updRun').addEventListener('click', async () => {
  if (!confirm('System-Update jetzt starten?')) return;
  try { await api('POST', '/api/system/update-run'); flash($('#updMsg'), 'Update gestartet. Mit „Aktualisieren“ im Bereich System prüfst du den Stand.'); setTimeout(loadSystem, 4000); }
  catch (err) { flash($('#updMsg'), err.message, true); }
});

$('#prefTheme').addEventListener('change', (e) => { store.set('cw.theme', e.target.value); applyTheme(e.target.value); });
$('#prefModel').addEventListener('change', (e) => { opts.model = e.target.value; renderOpts(); });
$('#prefEffort').addEventListener('change', (e) => { opts.effort = e.target.value; renderOpts(); });

// ---------- Start ----------
async function start() {
  try { status = await api('GET', '/api/status'); } catch { return; }
  $('#login').hidden = true; $('#app').hidden = false;
  renderLimit();
  $('#rootLabel').textContent = status.projectRoot;
  renderAuthWarn();
  running = new Set(status.running);
  try { Object.assign(opts, JSON.parse(store.get('cw.opts', '{}'))); } catch { /* defaults */ }
  try { ctx = JSON.parse(store.get('cw.ctx', '[]')); } catch { ctx = []; }
  renderOpts();
  loadExtModels();
  me = (await api('GET', '/api/me')).user || '';
  $('#whoami').textContent = me; $('#avatar').textContent = me.slice(0, 1).toUpperCase();
  setCollapsed(!!store.get('cw.collapsed', ''));
  renderSuggestions();
  await Promise.all([refreshHosts(), refreshPcs()]);
  ctx = ctx.filter((c) => c.machine === 'local' || hosts.some((h) => h.alias === c.machine) || pcOf(c.machine)); renderCtx();
  const fromHash = (location.hash.match(/s=([0-9a-f-]{36})/) || [])[1];
  current = fromHash || store.get('cw.session', '') || null;
  await loadSessions();
  connect();
  if (!current) openSession(null);
}

(async () => {
  const r = await fetch('/api/me', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  if (r.user) start(); else { showLogin(); if (resetToken()) loginPane('resetForm'); }
})();

// ---------- Auto-reload after an app update ----------
(function autoReload() {
  let ver = null;
  async function check() {
    try {
      const r = await fetch('/api/version', { cache: 'no-store', credentials: 'same-origin' });
      if (!r.ok) return;
      const { v } = await r.json();
      if (ver && v !== ver) { location.reload(); return; }
      ver = v;
    } catch { /* server restarting – try again */ }
  }
  check();
  setInterval(check, 15000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
})();

// ---------- Claude-Verbindung ----------
function renderAuthWarn() {
  const bad = !status.authConfigured || !!status.authError;
  $('#authWarn').hidden = !bad;
  $('#authWarnText').textContent = status.authError ? 'Die Claude-Anmeldung ist abgelaufen oder ungültig.' : 'Claude ist noch nicht verbunden.';
}
async function refreshAuthWarn() {
  try { const s = await api('GET', '/api/status'); status.authConfigured = s.authConfigured; status.authError = s.authError; renderAuthWarn(); } catch { /* offline */ }
}
$('#authWarnBtn').addEventListener('click', () => {
  showView('settings');
  setTimeout(() => { $('#setClaude').scrollIntoView({ behavior: 'smooth', block: 'start' }); claudeAuthStart(); }, 50);
});
function claudeAuthRender(r) {
  const box = $('#setClaude'), step = r.state === 'waiting' || r.state === 'checking' ? 'waiting' : 'idle';
  for (const d of box.querySelectorAll('[data-step]')) d.hidden = d.dataset.step !== step;
  if (r.url) box.querySelector('[data-link]').href = r.url;
  const st = box.querySelector('[data-status]');
  if (r.state === 'done') st.textContent = '✅ Verbunden – neue Chats laufen über dein Abo.';
  else if (r.authError) st.textContent = '⚠️ Anmeldung abgelaufen oder ungültig. Bitte neu verbinden.';
  else if (r.hasToken || status.authConfigured) st.textContent = '✅ Verbunden mit deinem Claude-Abo. Neu verbinden ist nur nötig, wenn Chats mit einem Anmeldefehler abbrechen.';
  else st.textContent = '⚠️ Noch nicht verbunden.';
  box.querySelector('[data-start]').textContent = (r.hasToken || status.authConfigured) && r.state !== 'error' ? 'Neu verbinden' : 'Mit Claude-Abo verbinden';
  const m = box.querySelector('[data-msg]');
  m.className = 'note-msg' + (r.state === 'error' ? ' bad' : '');
  m.textContent = r.state === 'error' ? r.error : r.state === 'checking' ? 'Prüfe Code …' : '';
}
async function claudeAuthLoad() {
  try { claudeAuthRender(await api('GET', '/api/claude-auth')); } catch (e) { claudeAuthRender({ state: 'error', error: e.message }); }
}
async function claudeAuthStart() {
  const m = $('#setClaude [data-msg]');
  m.className = 'note-msg'; m.textContent = 'Anmeldelink wird erzeugt …';
  try { claudeAuthRender(await api('POST', '/api/claude-auth/start')); } catch (e) { claudeAuthRender({ state: 'error', error: e.message }); }
}
$('#setClaude [data-start]').addEventListener('click', claudeAuthStart);
$('#setClaude [data-cancel]').addEventListener('click', async () => { claudeAuthRender(await api('POST', '/api/claude-auth/cancel').catch(() => ({ state: 'idle' }))); });
$('#setClaude [data-send]').addEventListener('click', async () => {
  const inp = $('#setClaude [data-code]'), m = $('#setClaude [data-msg]');
  m.className = 'note-msg'; m.textContent = 'Prüfe Code …';
  try {
    const r = await api('POST', '/api/claude-auth/code', { code: inp.value });
    inp.value = '';
    claudeAuthRender(r);
    if (r.state === 'done') { status.authConfigured = true; status.authError = ''; renderAuthWarn(); }
  } catch (e) { m.className = 'note-msg bad'; m.textContent = e.message; }
});
$('#setClaude [data-code]').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#setClaude [data-send]').click(); } });
