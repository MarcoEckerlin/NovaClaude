'use strict';
const $ = (s) => document.querySelector(s);
const el = (t, cls, txt) => { const e = document.createElement(t); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const ST = { verbunden: ['Verbunden', 'ok'], verbinde: ['Verbinde …', 'warn'], getrennt: ['Getrennt', 'bad'], aus: ['Aus', 'bad'], 'nicht gekoppelt': ['Nicht gekoppelt', 'warn'], abgelehnt: ['Abgelehnt', 'bad'], entkoppelt: ['Entkoppelt', 'bad'] };
const MODES = [['read', 'Lesen'], ['ask', 'Nachfragen'], ['full', 'Voll']];
let S = null;

function render(s) {
  S = s;
  $('#ver').textContent = `Desktop ${s.version}`;
  $('#pairBox').hidden = s.paired; $('#mainBox').hidden = !s.paired;
  const [txt, cls] = s.paused ? ['Pausiert', 'bad'] : (ST[s.agent.state] || [s.agent.state, 'warn']);
  const st = $('#status'); st.textContent = txt; st.className = `pill ${cls}`; st.title = s.agent.detail || '';
  if (!s.paired) { if (!$('#pcName').value) $('#pcName').placeholder = 'z. B. Arbeits-PC'; if (s.server && !document.forms.pairForm.server.value) document.forms.pairForm.server.value = s.server; return; }
  $('#pcTitle').textContent = s.name || 'Dieser PC';
  $('#serverLine').textContent = `${s.server}${s.agent.detail && s.agent.state !== 'verbunden' ? ` · ${s.agent.detail}` : ''}`;
  $('#paused').checked = s.paused;
  $('#shareOllama').checked = s.shareOllama;
  if (document.activeElement !== $('#ollamaUrl')) $('#ollamaUrl').value = s.ollamaUrl;
  $('#autostart').checked = s.autostart; $('#autoRow').hidden = s.platform === 'linux';
  const ul = $('#folders'); ul.replaceChildren();
  if (!s.folders.length) ul.append(el('li', 'empty', 'Noch keine Ordner freigegeben.'));
  for (const f of s.folders) {
    const li = el('li', 'folder');
    li.append(el('span', 'path', f.path));
    const seg = el('div', 'seg');
    for (const [m, label] of MODES) {
      const b = el('button', f.mode === m ? `on ${m}` : '', label);
      b.addEventListener('click', async () => render(await window.nova.setFolderMode({ path: f.path, mode: m })));
      seg.append(b);
    }
    const x = el('button', 'x', '✕'); x.title = 'Freigabe entfernen';
    x.addEventListener('click', async () => render(await window.nova.removeFolder(f.path)));
    li.append(seg, x); ul.append(li);
  }
  const log = $('#activity'); log.replaceChildren();
  if (!s.activity.length) log.append(el('li', 'empty', 'Noch nichts passiert.'));
  for (const a of s.activity) {
    const li = el('li', a.ok ? '' : 'fail');
    li.append(el('time', '', new Date(a.time).toLocaleTimeString('de-DE')), el('b', '', a.op), el('span', '', `${a.detail || ''}${a.error ? ` – ${a.error}` : ''}`));
    log.append(li);
  }
}

$('#pairForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#pairErr').textContent = '';
  const f = e.target; const btn = f.querySelector('button'); btn.disabled = true; btn.textContent = 'Kopple …';
  try { render(await window.nova.pair({ server: f.server.value.trim(), code: f.code.value.trim(), name: f.name.value.trim() })); }
  catch (err) { $('#pairErr').textContent = String(err.message || err).replace(/^Error invoking remote method '\w+': (Error: )?/, ''); }
  btn.disabled = false; btn.textContent = 'Koppeln';
});
$('#openMain').addEventListener('click', () => window.nova.openMain());
$('#paused').addEventListener('change', async (e) => render(await window.nova.setPaused(e.target.checked)));
$('#addFolder').addEventListener('click', async () => render(await window.nova.addFolder()));
const saveOllama = async () => { try { render(await window.nova.setOllama({ share: $('#shareOllama').checked, url: $('#ollamaUrl').value })); } catch (e) { alert(e.message); } };
$('#shareOllama').addEventListener('change', saveOllama);
$('#ollamaUrl').addEventListener('change', saveOllama);
$('#autostart').addEventListener('change', async (e) => render(await window.nova.setAutostart(e.target.checked)));
$('#reconnect').addEventListener('click', async () => render(await window.nova.reconnect()));
$('#unpair').addEventListener('click', async () => { if (confirm('Diesen PC entkoppeln? Danach ist ein neuer Code nötig.')) render(await window.nova.unpair()); });
window.nova.onState(render);
window.nova.state().then(render);
