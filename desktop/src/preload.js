'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('nova', {
  state: call('state'), pair: call('pair'), unpair: call('unpair'), addFolder: call('addFolder'), setFolderMode: call('setFolderMode'),
  removeFolder: call('removeFolder'), setPaused: call('setPaused'), setOllama: call('setOllama'), setAutostart: call('setAutostart'),
  openMain: call('openMain'), reconnect: call('reconnect'), openExternal: call('openExternal'),
  onState: (cb) => ipcRenderer.on('state', (e, s) => cb(s)),
});
