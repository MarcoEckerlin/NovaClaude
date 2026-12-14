// Einstellungen der Desktop-App (JSON-Datei im Benutzerordner).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = { server: '', token: '', pcId: '', name: '', folders: [], paused: false, shareOllama: true, ollamaUrl: 'http://127.0.0.1:11434', autostart: true };

function createConfig(file) {
  let cfg = { ...DEFAULTS };
  try { cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* erster Start */ }
  return {
    get: () => cfg,
    set(patch) {
      cfg = { ...cfg, ...patch };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      return cfg;
    },
  };
}
module.exports = { createConfig, DEFAULTS };
