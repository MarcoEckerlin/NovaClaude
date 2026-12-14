#!/usr/bin/env node
// Agent ohne Oberfläche (z. B. Linux ohne Desktop oder zum Testen).
//   node src/headless.js pair <server> <code> [name]
//   node src/headless.js share <ordner> [read|ask|full]
//   node src/headless.js            → verbinden und laufen lassen
// Einstellungen: $NOVACLAUDE_CONFIG oder ~/.config/novaclaude/config.json. "ask" wird ohne Oberfläche immer abgelehnt.
'use strict';
const os = require('node:os');
const path = require('node:path');
const { createConfig } = require('./config');
const { Agent, pair } = require('./agent');
const { version } = require('../package.json');

const conf = createConfig(process.env.NOVACLAUDE_CONFIG || path.join(os.homedir(), '.config', 'novaclaude', 'config.json'));
const [cmd, a, b, c] = process.argv.slice(2);

(async () => {
  if (cmd === 'pair') {
    const r = await pair(a, b, c);
    conf.set({ server: a.replace(/\/+$/, ''), token: r.token, pcId: r.id, name: r.name });
    return console.log(`Gekoppelt als „${r.name}“.`);
  }
  if (cmd === 'share') {
    const p = path.resolve(a); const mode = ['read', 'ask', 'full'].includes(b) ? b : 'read';
    conf.set({ folders: [...conf.get().folders.filter((f) => f.path !== p), { path: p, mode }] });
    return console.log(`Freigegeben: ${p} (${mode})`);
  }
  const agent = new Agent({ getConfig: conf.get, version, confirm: async () => false });
  agent.on('state', (s) => console.log(`[${new Date().toLocaleTimeString()}] ${s.state} ${s.detail || ''}`));
  agent.on('activity', (x) => console.log(`  ${x.ok ? '✓' : '✗'} ${x.op} ${x.detail}${x.error ? ` – ${x.error}` : ''}`));
  agent.on('log', (l) => console.log(`  ${l}`));
  agent.on('unpaired', () => process.exit(2));
  agent.start();
})().catch((e) => { console.error(e.message); process.exit(1); });
