// NovaClaude Desktop: zeigt die Web-Oberfläche des Servers und betreibt den PC-Agent (Tray, Ordnerfreigaben, Rückfragen).
'use strict';
const path = require('node:path');
const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage, Notification, session } = require('electron');
const { createConfig } = require('./config');
const { Agent, pair } = require('./agent');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
const SMOKE = process.argv.includes('--smoke'); // Starttest in CI: Einstellungsfenster laden, prüfen, beenden
if (SMOKE) process.on('uncaughtException', (e) => { console.error('SMOKE FAIL', e); app.exit(1); });
app.setAppUserModelId('de.novaclaude.desktop');

const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const conf = createConfig(path.join(app.getPath('userData'), 'config.json'));
const activity = [];
let mainWin = null; let setWin = null; let tray = null; let quitting = false;

const agent = new Agent({ getConfig: () => conf.get(), confirm: askUser, version: app.getVersion() });
agent.on('state', () => { updateTray(); pushState(); });
agent.on('activity', (a) => { activity.unshift(a); activity.length = Math.min(activity.length, 200); pushState(); });
agent.on('unpaired', () => {
  conf.set({ token: '', pcId: '' });
  new Notification({ title: 'NovaClaude', body: 'Dieser PC wurde auf dem Server entkoppelt. Bitte neu koppeln.' }).show();
  openSettings();
});

// ---------- Rückfrage bei Ordnern mit Recht „nachfragen“ ----------
async function askUser({ folder, what }) {
  const n = new Notification({ title: 'NovaClaude möchte etwas ändern', body: what.split('\n')[0] });
  n.show();
  const parent = BrowserWindow.getFocusedWindow() || undefined;
  const timeout = new Promise((r) => setTimeout(() => r({ response: 2, timedOut: true }), 120e3));
  const box = dialog.showMessageBox(parent, {
    type: 'question', title: 'NovaClaude – Bestätigung', noLink: true, defaultId: 2, cancelId: 2,
    message: 'Claude möchte auf diesem PC etwas ändern:', detail: `${what}\n\nOrdner: ${folder}\n(ohne Antwort nach 2 Minuten abgelehnt)`,
    buttons: ['Erlauben', 'Für diesen Ordner immer erlauben', 'Ablehnen'],
  });
  const r = await Promise.race([box, timeout]);
  if (r.response === 1) {
    conf.set({ folders: conf.get().folders.map((f) => (f.path === folder ? { ...f, mode: 'full' } : f)) });
    agent.sendInfo(); pushState();
  }
  return r.response === 0 || r.response === 1;
}

// ---------- Fenster ----------
function sameOrigin(url) {
  try { return new URL(url).origin === new URL(conf.get().server).origin; } catch { return false; }
}

function openMain() {
  const cfg = conf.get();
  if (!cfg.server) return openSettings();
  if (mainWin) { mainWin.show(); mainWin.focus(); return; }
  mainWin = new BrowserWindow({
    width: 1280, height: 860, minWidth: 380, minHeight: 500, icon: ICON, title: 'NovaClaude', autoHideMenuBar: true, show: false,
    backgroundColor: '#14121f', webPreferences: { contextIsolation: true, sandbox: true, spellcheck: true },
  });
  mainWin.loadURL(cfg.server);
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (sameOrigin(url)) return { action: 'allow' };
    shell.openExternal(url); return { action: 'deny' };
  });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); shell.openExternal(url); } });
  mainWin.webContents.on('did-fail-load', (e, code, desc, url) => {
    if (code === -3) return; // abgebrochen (Weiterleitung)
    mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="font:15px system-ui;background:#14121f;color:#eee;padding:3rem">
      <h2>Server nicht erreichbar</h2><p>${url}</p><p>${desc}</p><p>Läuft Tailscale bzw. ist der Server an? <a style="color:#b39dff" href="${cfg.server}">Erneut versuchen</a></p></body>`)}`);
  });
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.on('closed', () => { mainWin = null; });
}

function openSettings() {
  if (setWin) { setWin.show(); setWin.focus(); return; }
  setWin = new BrowserWindow({
    width: 760, height: 820, minWidth: 420, icon: ICON, title: 'NovaClaude – Einstellungen', autoHideMenuBar: true,
    backgroundColor: '#14121f', webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  setWin.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  setWin.on('closed', () => { setWin = null; });
}

// ---------- Tray ----------
const STATE_TXT = { verbunden: 'Verbunden', verbinde: 'Verbinde …', getrennt: 'Getrennt', aus: 'Aus', 'nicht gekoppelt': 'Nicht gekoppelt', abgelehnt: 'Abgelehnt', entkoppelt: 'Entkoppelt' };
function updateTray() {
  if (!tray) return;
  const cfg = conf.get();
  const st = `${cfg.paused ? 'Pausiert' : STATE_TXT[agent.state] || agent.state}${cfg.name ? ` · ${cfg.name}` : ''}`;
  tray.setToolTip(`NovaClaude – ${st}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Agent: ${st}`, enabled: false },
    { type: 'separator' },
    { label: 'NovaClaude öffnen', click: openMain },
    { label: 'Ordner & Einstellungen …', click: openSettings },
    { label: 'Agent pausieren (Not-Aus)', type: 'checkbox', checked: !!cfg.paused, click: (i) => setPaused(i.checked) },
    { type: 'separator' },
    { label: 'Beenden', click: () => { quitting = true; agent.stop(); app.quit(); } },
  ]));
}
function setPaused(p) { conf.set({ paused: !!p }); agent.sendInfo(); updateTray(); pushState(); }

// ---------- Einstellungsfenster (IPC) ----------
function state() {
  const c = conf.get();
  return { server: c.server, paired: !!c.token, name: c.name, folders: c.folders, paused: c.paused, shareOllama: c.shareOllama, ollamaUrl: c.ollamaUrl,
    autostart: c.autostart, agent: { state: agent.state, detail: agent.detail }, activity: activity.slice(0, 50), version: app.getVersion(), platform: process.platform };
}
function pushState() { setWin?.webContents.send('state', state()); }
const changed = () => { agent.sendInfo(); pushState(); };

ipcMain.handle('state', () => state());
ipcMain.handle('pair', async (e, { server, code, name }) => {
  let url;
  try { url = new URL(/^https?:\/\//.test(server) ? server : `https://${server}`); } catch { throw new Error('Ungültige Server-Adresse'); }
  const base = url.origin;
  const r = await pair(base, code, name);
  conf.set({ server: base, token: r.token, pcId: r.id, name: r.name });
  agent.start(); pushState(); openMain();
  return state();
});
ipcMain.handle('unpair', () => { agent.stop(); conf.set({ token: '', pcId: '' }); pushState(); return state(); });
ipcMain.handle('addFolder', async () => {
  const r = await dialog.showOpenDialog(setWin, { title: 'Projektordner freigeben', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return state();
  const p = r.filePaths[0];
  if (/^[a-zA-Z]:\\?$/.test(p) || p === '/' || p === require('node:os').homedir()) {
    const ok = await dialog.showMessageBox(setWin, { type: 'warning', buttons: ['Trotzdem freigeben', 'Abbrechen'], cancelId: 1, message: 'Wirklich ein ganzes Laufwerk bzw. den kompletten Benutzerordner freigeben?', detail: 'Besser nur einzelne Projektordner freigeben.' });
    if (ok.response !== 0) return state();
  }
  conf.set({ folders: [...conf.get().folders.filter((f) => f.path !== p), { path: p, mode: 'ask' }] });
  changed(); return state();
});
ipcMain.handle('setFolderMode', (e, { path: p, mode }) => {
  if (!['read', 'ask', 'full'].includes(mode)) return state();
  conf.set({ folders: conf.get().folders.map((f) => (f.path === p ? { ...f, mode } : f)) }); changed(); return state();
});
ipcMain.handle('removeFolder', (e, p) => { conf.set({ folders: conf.get().folders.filter((f) => f.path !== p) }); changed(); return state(); });
ipcMain.handle('setPaused', (e, p) => { setPaused(p); return state(); });
ipcMain.handle('setOllama', (e, { share, url }) => {
  const u = String(url || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\/[^\s]+$/.test(u)) throw new Error('Ungültige Ollama-Adresse');
  conf.set({ shareOllama: !!share, ollamaUrl: u || 'http://127.0.0.1:11434' }); changed(); return state();
});
ipcMain.handle('setAutostart', (e, on) => { conf.set({ autostart: !!on }); applyAutostart(); return state(); });
ipcMain.handle('openMain', () => openMain());
ipcMain.handle('reconnect', () => { agent.start(); return state(); });
ipcMain.handle('openExternal', (e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });

function applyAutostart() {
  if (process.platform === 'linux') return;
  app.setLoginItemSettings({ openAtLogin: !!conf.get().autostart, args: ['--hidden'] });
}

// ---------- Start ----------
app.on('second-instance', () => openMain());
app.on('window-all-closed', (e) => e.preventDefault?.()); // im Tray weiterlaufen
app.on('before-quit', () => { quitting = true; });

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  // Mikrofon (Diktat), Benachrichtigungen und Zwischenablage für die Web-Oberfläche erlauben – nur für den eigenen Server.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => {
    cb(sameOrigin(details.requestingUrl || wc.getURL()) && ['media', 'notifications', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen'].includes(perm));
  });
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: process.platform === 'darwin' ? 18 : 32, height: process.platform === 'darwin' ? 18 : 32 }));
  tray.on('click', openMain);
  updateTray();
  applyAutostart();
  if (SMOKE) {
    openSettings();
    setWin.webContents.once('did-finish-load', async () => {
      const r = await setWin.webContents.executeJavaScript("window.nova.state().then((s) => ({ ui: !!document.querySelector('#pairBox'), version: s.version, agent: s.agent.state }))").catch((e) => ({ error: String(e) }));
      console.log('SMOKE', JSON.stringify(r));
      app.exit(r.ui && r.version ? 0 : 1);
    });
    setTimeout(() => { console.error('SMOKE TIMEOUT'); app.exit(1); }, 30e3);
    return;
  }
  const cfg = conf.get();
  if (cfg.token) { agent.start(); if (!process.argv.includes('--hidden')) openMain(); } else openSettings();
});
