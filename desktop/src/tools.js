// Werkzeuge des Desktop-Agents. Alles läuft nur innerhalb der freigegebenen Ordner; die Rechte
// (read = nur lesen, ask = Änderungen nach Rückfrage, full = voll) werden hier erzwungen.
'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const WIN = process.platform === 'win32';
const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.venv', 'venv', '__pycache__', 'target', 'bin', 'obj', '.idea', '.vs', 'coverage', '.cache', '.gradle', '.terraform']);
const MARKERS = [
  ['package.json', 'Node.js'], ['pyproject.toml', 'Python'], ['requirements.txt', 'Python'], ['Cargo.toml', 'Rust'], ['go.mod', 'Go'],
  ['pom.xml', 'Java (Maven)'], ['build.gradle', 'Java/Kotlin (Gradle)'], ['build.gradle.kts', 'Kotlin (Gradle)'], ['composer.json', 'PHP'],
  ['Gemfile', 'Ruby'], ['pubspec.yaml', 'Flutter/Dart'], ['CMakeLists.txt', 'C/C++ (CMake)'], ['Makefile', 'Make'], ['docker-compose.yml', 'Docker Compose'],
  ['Dockerfile', 'Docker'], ['index.html', 'Web (HTML)'],
];

const posix = (p) => String(p).replace(/\\/g, '/');
const norm = (p) => { const r = path.resolve(String(p || '').replace(/\//g, path.sep)); return WIN ? r.toLowerCase() : r; };
const cut = (s, n = 30000) => (s.length > n ? `${s.slice(0, n / 2)}\n… (${s.length - n} Zeichen ausgelassen) …\n${s.slice(-n / 2)}` : s);
const fail = (msg) => { throw new Error(msg); };

async function realish(p) {
  // realpath des Ziels bzw. des nächsten existierenden Elternordners (für neue Dateien)
  let cur = path.resolve(String(p).replace(/\//g, path.sep)); const rest = [];
  for (;;) {
    try { return path.join(await fsp.realpath(cur), ...rest); } catch {
      const up = path.dirname(cur); if (up === cur) return path.resolve(p);
      rest.unshift(path.basename(cur)); cur = up;
    }
  }
}

function folderOf(folders, abs) {
  const a = norm(abs);
  return folders.map((f) => ({ f, n: norm(f.path) })).filter(({ n }) => a === n || a.startsWith(n.endsWith(path.sep) ? n : n + path.sep))
    .sort((x, y) => y.n.length - x.n.length)[0]?.f || null;
}

async function resolve(cfg, p, base) {
  if (!p) fail('Pfad fehlt');
  let raw = String(p).replace(/^~(?=[/\\]|$)/, require('node:os').homedir());
  if (!path.isAbsolute(raw.replace(/\//g, path.sep)) && !/^[a-zA-Z]:[/\\]/.test(raw)) {
    if (!base) fail(`Bitte einen absoluten Pfad angeben (freigegeben: ${cfg.folders.map((f) => posix(f.path)).join(', ') || 'nichts'})`);
    raw = path.join(base, raw);
  }
  const abs = await realish(raw);
  const folder = folderOf(cfg.folders, abs);
  if (!folder) fail(`Kein Zugriff: ${posix(abs)} liegt in keinem freigegebenen Ordner. Freigegeben: ${cfg.folders.map((f) => posix(f.path)).join(', ') || 'nichts'}`);
  return { abs, folder };
}

async function allowWrite(ctx, folder, what) {
  if (folder.mode === 'full') return;
  if (folder.mode !== 'ask') fail(`Der Ordner ${posix(folder.path)} ist nur zum Lesen freigegeben.`);
  const ok = await ctx.confirm({ folder: folder.path, what });
  if (!ok) fail('Vom Nutzer am PC abgelehnt (oder keine Antwort). Nicht erneut versuchen, sondern nachfragen.');
}

async function* walk(dir, root, limit = { n: 0, max: 20000 }) {
  let items; try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const d of items) {
    if (limit.n++ > limit.max) return;
    const full = path.join(dir, d.name);
    if (d.isDirectory()) { if (!IGNORE.has(d.name)) yield* walk(full, root, limit); } else if (d.isFile()) yield { full, rel: posix(path.relative(root, full)) };
  }
}

function globRe(g) {
  let re = '';
  const s = posix(g).replace(/^\.\//, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*' && s[i + 1] === '*') { re += s[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += s[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const j = s.indexOf('}', i); if (j > i) { re += `(?:${s.slice(i + 1, j).split(',').map((x) => x.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`; i = j; } else re += '\\{'; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, WIN ? 'i' : '');
}
const globMatch = (g, rel) => { const re = globRe(g); return re.test(rel) || (!posix(g).includes('/') && re.test(rel.split('/').pop())); };

const run = (cmd, args, cwd, ms = 5000) => new Promise((res) => execFile(cmd, args, { cwd, timeout: ms, windowsHide: true, maxBuffer: 2e6 }, (e, out) => res(e ? '' : String(out))));

function gitBranch(dir) {
  try { const h = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim(); return h.startsWith('ref:') ? h.split('/').slice(2).join('/') : h.slice(0, 8); } catch { return ''; }
}
function kindOf(dir) {
  const k = MARKERS.filter(([f]) => fs.existsSync(path.join(dir, f))).map(([, n]) => n);
  try { if (!k.length && fs.readdirSync(dir).some((f) => /\.(sln|csproj)$/.test(f))) k.push('.NET'); } catch { /* */ }
  return [...new Set(k)];
}
// Kurzinfo für die Ordnerliste auf dem Server
function summarize(f) {
  return { path: posix(f.path), name: path.basename(f.path), mode: f.mode, kind: kindOf(f.path).slice(0, 2).join(', '), branch: gitBranch(f.path) };
}

function shellSpawn(command, cwd) {
  if (WIN) {
    const pre = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ";
    return spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', pre + command], { cwd, windowsHide: true });
  }
  return spawn(process.env.SHELL || '/bin/bash', ['-lc', command], { cwd, detached: true });
}
function killTree(p) {
  try { if (WIN) spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); else process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ }
}

const OPS = {
  async tree(cfg, a) {
    const fl = cfg.folders;
    if (!a.path) {
      if (fl.length === 1) return OPS.tree(cfg, { path: fl[0].path });
      return { path: '', root: '', rootLabel: 'Freigegebene Ordner', dirs: fl.map((f) => path.basename(f.path)), dirPaths: fl.map((f) => posix(f.path)), files: 0 };
    }
    const { abs, folder } = await resolve(cfg, a.path);
    const items = await fsp.readdir(abs, { withFileTypes: true });
    const dirs = items.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => d.name).sort((x, y) => x.localeCompare(y));
    const root = posix(folder.path);
    return { path: posix(abs), root, rootLabel: path.basename(folder.path), dirs, files: items.filter((d) => d.isFile()).length, ...(fl.length > 1 && norm(abs) === norm(folder.path) ? { up: '' } : {}) };
  },

  async project(cfg, a) {
    const { abs } = await resolve(cfg, a.path);
    const out = [`Pfad: ${posix(abs)}`];
    const kinds = kindOf(abs);
    out.push(`Typ: ${kinds.join(', ') || 'unbekannt'}`);
    if (fs.existsSync(path.join(abs, '.git'))) {
      const st = await run('git', ['status', '--short', '--branch'], abs);
      const log = await run('git', ['log', '--oneline', '-8'], abs);
      out.push(st ? `git status:\n${cut(st.trim(), 3000)}` : `git-Branch: ${gitBranch(abs)} (git nicht installiert?)`);
      if (log) out.push(`Letzte Commits:\n${log.trim()}`);
    }
    try {
      const pj = JSON.parse(await fsp.readFile(path.join(abs, 'package.json'), 'utf8'));
      out.push(`package.json: ${pj.name || ''}${pj.version ? `@${pj.version}` : ''}`);
      if (pj.scripts) out.push(`Skripte (npm run …):\n${Object.entries(pj.scripts).map(([k, v]) => `  ${k}: ${v}`).join('\n')}`);
      const deps = Object.keys({ ...pj.dependencies, ...pj.devDependencies });
      if (deps.length) out.push(`Abhängigkeiten: ${deps.slice(0, 40).join(', ')}${deps.length > 40 ? ' …' : ''}`);
      const lock = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'package-lock.json'].find((f) => fs.existsSync(path.join(abs, f)));
      if (lock) out.push(`Paketmanager: ${lock.split(/[-.]/)[0]}`);
    } catch { /* kein Node-Projekt */ }
    for (const f of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Makefile']) {
      try { out.push(`${f}:\n${cut((await fsp.readFile(path.join(abs, f), 'utf8')).split('\n').slice(0, 30).join('\n'), 2000)}`); } catch { /* */ }
    }
    const readme = (await fsp.readdir(abs).catch(() => [])).find((f) => /^readme(\.md|\.txt)?$/i.test(f));
    if (readme) out.push(`${readme} (Anfang):\n${(await fsp.readFile(path.join(abs, readme), 'utf8')).split('\n').slice(0, 25).join('\n')}`);
    const top = await fsp.readdir(abs, { withFileTypes: true }).catch(() => []);
    out.push(`Inhalt:\n${top.filter((d) => d.name !== '.git').slice(0, 80).map((d) => (d.isDirectory() ? `${d.name}/` : d.name)).join('  ')}`);
    for (const f of ['CLAUDE.md', 'AGENTS.md', '.cursorrules']) {
      try { out.push(`${f}:\n${cut(await fsp.readFile(path.join(abs, f), 'utf8'), 6000)}`); } catch { /* */ }
    }
    return { text: out.join('\n\n') };
  },

  async shell(cfg, a, ctx) {
    const { abs, folder } = await resolve(cfg, a.cwd);
    await allowWrite(ctx, folder, `Befehl in ${posix(abs)}:\n${a.command}`);
    const timeoutS = Math.min(Math.max(Number(a.timeout) || 120, 1), 600);
    return new Promise((res) => {
      let p; try { p = shellSpawn(String(a.command || ''), abs); } catch (e) { return res({ text: e.message, isError: true }); }
      let out = '';
      const add = (d) => { if (out.length < 400000) out += d; };
      p.stdout.on('data', add); p.stderr.on('data', add);
      const t = setTimeout(() => { out += `\n[Abgebrochen nach ${timeoutS} s]`; killTree(p); }, timeoutS * 1000);
      ctx.signal.addEventListener('abort', () => killTree(p), { once: true });
      p.on('close', (code) => { clearTimeout(t); res({ text: (cut(out) || '(keine Ausgabe)') + (code ? `\n[Exit-Code ${code}]` : ''), isError: code !== 0 }); });
      p.on('error', (e) => { clearTimeout(t); res({ text: e.message, isError: true }); });
    });
  },

  async read(cfg, a) {
    const { abs } = await resolve(cfg, a.path);
    const st = await fsp.stat(abs);
    if (st.size > 20e6) fail(`Datei zu groß (${Math.round(st.size / 1e6)} MB)`);
    const buf = await fsp.readFile(abs);
    if (buf.subarray(0, 8000).includes(0)) return { text: `Binärdatei (${st.size} Bytes)`, isError: true };
    const lines = buf.toString('utf8').split('\n');
    const from = Math.max(Number(a.offset) || 1, 1);
    const n = Math.min(Number(a.limit) || 400, 2000);
    const part = lines.slice(from - 1, from - 1 + n).map((l, i) => `${String(from + i).padStart(5)}\t${l.replace(/\r$/, '')}`).join('\n');
    return { text: cut(part + (from - 1 + n < lines.length ? `\n… (${lines.length} Zeilen gesamt)` : '')) };
  },

  async list(cfg, a) {
    const { abs } = await resolve(cfg, a.path);
    const items = await fsp.readdir(abs, { withFileTypes: true });
    const rows = await Promise.all(items.map(async (d) => {
      if (d.isDirectory()) return `${d.name}/`;
      const s = await fsp.stat(path.join(abs, d.name)).catch(() => null);
      return `${d.name}${s ? `  (${s.size} B)` : ''}`;
    }));
    return { text: rows.sort().join('\n') || '(leer)' };
  },

  async find(cfg, a) {
    const { abs } = await resolve(cfg, a.path);
    const hits = [];
    for await (const f of walk(abs, abs)) { if (globMatch(a.pattern || '*', f.rel)) { hits.push(f.rel); if (hits.length >= 500) break; } }
    return { text: hits.length ? `${hits.join('\n')}${hits.length >= 500 ? '\n… (max. 500)' : ''}` : 'Keine Treffer' };
  },

  async search(cfg, a) {
    const { abs } = await resolve(cfg, a.path);
    let re; try { re = new RegExp(String(a.pattern), a.ignore_case ? 'i' : ''); } catch (e) { fail(`Ungültiger Ausdruck: ${e.message}`); }
    const hits = [];
    for await (const f of walk(abs, abs)) {
      if (a.glob && !globMatch(a.glob, f.rel)) continue;
      let buf; try { const st = await fsp.stat(f.full); if (st.size > 2e6) continue; buf = await fsp.readFile(f.full); } catch { continue; }
      if (buf.subarray(0, 4000).includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) { hits.push(`${f.rel}:${i + 1}:${lines[i].trim().slice(0, 300)}`); if (hits.length >= 300) break; }
      if (hits.length >= 300) break;
    }
    return { text: hits.length ? `${hits.join('\n')}${hits.length >= 300 ? '\n… (max. 300 Treffer)' : ''}` : 'Keine Treffer' };
  },

  async write(cfg, a, ctx) {
    const { abs, folder } = await resolve(cfg, a.path);
    const content = String(a.content ?? '');
    await allowWrite(ctx, folder, `Datei schreiben: ${posix(abs)} (${content.length} Zeichen)`);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content);
    ctx.activity?.(`geschrieben ${posix(abs)}`);
    return { text: `Geschrieben: ${posix(abs)}` };
  },

  async edit(cfg, a, ctx) {
    const { abs, folder } = await resolve(cfg, a.path);
    const s = await fsp.readFile(abs, 'utf8');
    const old = String(a.old ?? ''); const nw = String(a.new ?? '');
    // Windows-Zeilenenden tolerieren
    const crlf = !s.includes(old) && s.includes(old.replace(/\n/g, '\r\n'));
    const o = crlf ? old.replace(/\n/g, '\r\n') : old; const n = crlf ? nw.replace(/\n/g, '\r\n') : nw;
    const count = o ? s.split(o).length - 1 : 0;
    if (!count) return { text: 'old nicht gefunden', isError: true };
    if (count > 1 && !a.replace_all) return { text: `old kommt ${count}× vor – eindeutiger wählen oder replace_all setzen`, isError: true };
    await allowWrite(ctx, folder, `Datei ändern: ${posix(abs)}\n- ${old.slice(0, 300)}\n+ ${nw.slice(0, 300)}`);
    await fsp.writeFile(abs, a.replace_all ? s.split(o).join(n) : s.replace(o, () => n));
    return { text: `Geändert: ${posix(abs)}${count > 1 ? ` (${count} Stellen)` : ''}` };
  },

  // Lokales Ollama (nur diese Endpunkte, nur an die eingestellte Adresse)
  async ollama(cfg, a, ctx) {
    if (!cfg.shareOllama) fail('Ollama ist auf diesem PC nicht freigegeben.');
    if (!['/api/chat', '/api/tags', '/api/show'].includes(a.path)) fail('Nicht erlaubt');
    const r = await fetch(`${cfg.ollamaUrl.replace(/\/+$/, '')}${a.path}`, {
      method: a.body ? 'POST' : 'GET', body: a.body ? JSON.stringify(a.body) : undefined, headers: { 'content-type': 'application/json' }, signal: ctx.signal,
    });
    if (!r.ok) return { status: r.status, text: await r.text() };
    const dec = new TextDecoder();
    for await (const c of r.body) ctx.chunk(dec.decode(c, { stream: true }));
    return { status: r.status };
  },
};

async function ollamaModels(cfg) {
  if (!cfg.shareOllama || !cfg.ollamaUrl) return null;
  try {
    const r = await fetch(`${cfg.ollamaUrl.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(2500) });
    return { models: ((await r.json()).models || []).map((m) => m.name) };
  } catch { return null; }
}

module.exports = { OPS, summarize, ollamaModels, posix, globMatch };
