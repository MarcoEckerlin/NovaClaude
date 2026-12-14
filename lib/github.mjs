// GitHub-Anbindung: Token verbinden (auch für git/gh auf dem Server), eigene Repos auflisten,
// Repos nach /home/project/<name> klonen, aktualisieren und optional automatisch synchronisieren.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DATA_DIR, readJson, writeJson } from './store.mjs';

const FILE = path.join(DATA_DIR, 'github.json');
const DEFAULTS = { token: '', login: '', name: '', autoClone: false, autoPull: false, intervalMin: 30, lastSync: 0, lastLog: [] };
const load = () => ({ ...DEFAULTS, ...(readJson(FILE, {}) || {}) });
const save = (s) => writeJson(FILE, s);

function sh(cmd, args, { cwd, input, timeout = 10 * 60e3 } = {}) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { cwd, timeout, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || err?.message || '').trim() }));
    if (input != null) { p.stdin.end(input); }
  });
}

async function gh(token, url) {
  const r = await fetch(`https://api.github.com${url}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'NovaClaude' } });
  if (r.status === 401) throw new Error('GitHub lehnt das Token ab (ungültig oder abgelaufen).');
  if (!r.ok) throw new Error(`GitHub-Fehler ${r.status}`);
  return r.json();
}

// "owner/repo", https-URL oder git@github.com:owner/repo.git → { url, name }
export function parseRepo(input) {
  const s = String(input || '').trim();
  let m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i) || s.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i) || s.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  if (m) return { url: `https://github.com/${m[1]}/${m[2]}.git`, name: m[2], full: `${m[1]}/${m[2]}` };
  m = s.match(/^https:\/\/[\w.-]+(?::\d+)?\/(?:[\w.~-]+\/)*([\w.-]+?)(?:\.git)?\/?$/);
  if (m) return { url: s, name: m[1], full: s };
  throw new Error('Bitte „besitzer/repo“ oder eine GitHub-URL angeben.');
}

const fullOf = (url) => { const m = String(url).match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i); return m ? m[1].toLowerCase() : ''; };

export function githubRoutes(app, { projectRoot, inProject }) {
  // Lokale Git-Projekte unter /home/project
  async function localRepos() {
    const out = [];
    for (const e of fs.readdirSync(projectRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const dir = path.join(projectRoot, e.name);
      if (!fs.existsSync(path.join(dir, '.git'))) continue;
      const [origin, st] = await Promise.all([sh('git', ['-C', dir, 'remote', 'get-url', 'origin']), sh('git', ['-C', dir, 'status', '-sb', '--porcelain'])]);
      const lines = st.out.split('\n');
      const head = lines[0] || '';
      out.push({ name: e.name, path: dir, origin: origin.ok ? origin.out.replace(/\/\/[^@/]+@/, '//') : '', full: fullOf(origin.out),
        branch: (head.match(/^## ([^.\s]+)/) || [])[1] || '', ahead: +((head.match(/ahead (\d+)/) || [])[1] || 0), behind: +((head.match(/behind (\d+)/) || [])[1] || 0),
        dirty: lines.slice(1).filter(Boolean).length });
    }
    return out;
  }

  async function listRemote(s, ownerOnly = false) {
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const r = await gh(s.token, `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=${ownerOnly ? 'owner' : 'owner,collaborator,organization_member'}`);
      all.push(...r); if (r.length < 100) break;
    }
    return all.map((r) => ({ full: r.full_name, name: r.name, private: r.private, fork: r.fork, archived: r.archived, desc: r.description || '', lang: r.language || '', updated: Date.parse(r.pushed_at || r.updated_at), url: r.clone_url, branch: r.default_branch }));
  }

  async function clone(input, dirName) {
    const repo = parseRepo(input);
    const name = String(dirName || repo.name).trim();
    if (!name || name !== path.basename(name) || name.startsWith('.') || ['notizen', 'uploads'].includes(name)) throw new Error('Ungültiger Ordnername.');
    const dir = inProject(path.join(projectRoot, name), { mustExist: false });
    if (fs.existsSync(dir)) {
      const o = await sh('git', ['-C', dir, 'remote', 'get-url', 'origin']);
      if (o.ok && fullOf(o.out) && fullOf(o.out) === fullOf(repo.url)) return { path: dir, name, existed: true };
      throw new Error(`Den Ordner „${name}“ gibt es schon.`);
    }
    const r = await sh('git', ['clone', '--', repo.url, dir], { cwd: projectRoot });
    if (!r.ok) {
      fs.rmSync(dir, { recursive: true, force: true });
      if (/could not read Username|not found|Authentication failed/i.test(r.err)) throw new Error(`Repo „${repo.full}“ nicht gefunden – oder es ist privat. Für private Repos GitHub verbinden.`);
      throw new Error(`Klonen fehlgeschlagen: ${r.err.split('\n').slice(-3).join(' ')}`);
    }
    return { path: dir, name, existed: false };
  }

  async function pull(dir) {
    const r = await sh('git', ['-C', dir, 'pull', '--ff-only']);
    if (!r.ok) throw new Error(r.err.split('\n').slice(-3).join(' ') || 'git pull fehlgeschlagen');
    return r.out;
  }

  // Token auch für git (Credential-Helper) und die gh-CLI hinterlegen, damit Claude damit arbeiten kann.
  async function linkCli(token, user) {
    await sh('gh', ['auth', 'login', '--hostname', 'github.com', '--with-token'], { input: token });
    await sh('gh', ['auth', 'setup-git', '--hostname', 'github.com']);
    const n = await sh('git', ['config', '--global', 'user.name']);
    if (!n.out) await sh('git', ['config', '--global', 'user.name', user.name || user.login]);
    const m = await sh('git', ['config', '--global', 'user.email']);
    if (!m.out) await sh('git', ['config', '--global', 'user.email', `${user.id}+${user.login}@users.noreply.github.com`]);
  }

  let syncing = null;
  async function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      const s = load(); const log = [];
      const local = await localRepos();
      if (s.autoClone && s.token) {
        try {
          const have = new Set(local.map((l) => l.full).filter(Boolean));
          for (const r of await listRemote(s, true)) {
            if (r.archived || have.has(r.full.toLowerCase())) continue;
            try { const c = await clone(r.full); if (!c.existed) log.push(`＋ ${r.full} geklont`); } catch (e) { log.push(`✕ ${r.full}: ${e.message}`); }
          }
        } catch (e) { log.push(`✕ Repo-Liste: ${e.message}`); }
      }
      if (s.autoPull) {
        for (const l of local) {
          if (!l.full || l.dirty || l.ahead) continue;
          try { const o = await pull(l.path); if (!/Already up to date|Bereits aktuell/i.test(o)) log.push(`↓ ${l.name} aktualisiert`); } catch (e) { log.push(`✕ ${l.name}: ${e.message}`); }
        }
      }
      const cur = load(); cur.lastSync = Date.now(); cur.lastLog = log.slice(0, 50); save(cur);
      return log;
    })().finally(() => { syncing = null; });
    return syncing;
  }
  setInterval(() => {
    const s = load();
    if ((s.autoClone || s.autoPull) && Date.now() - s.lastSync > Math.max(5, s.intervalMin) * 60e3) sync().catch(() => {});
  }, 60e3).unref();

  const pub = (s) => ({ connected: !!s.token, login: s.login, name: s.name, autoClone: s.autoClone, autoPull: s.autoPull, intervalMin: s.intervalMin, lastSync: s.lastSync, lastLog: s.lastLog, syncing: !!syncing });
  const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: e.message }); } };

  app.get('/api/github', wrap(async () => pub(load())));
  app.put('/api/github', wrap(async (req) => {
    const s = load(); const b = req.body || {};
    if (typeof b.token === 'string' && b.token.trim()) {
      const token = b.token.trim();
      const user = await gh(token, '/user');
      Object.assign(s, { token, login: user.login, name: user.name || '' });
      await linkCli(token, user);
    }
    if (typeof b.autoClone === 'boolean') s.autoClone = b.autoClone;
    if (typeof b.autoPull === 'boolean') s.autoPull = b.autoPull;
    if (Number.isFinite(+b.intervalMin) && +b.intervalMin >= 5) s.intervalMin = Math.min(1440, Math.round(+b.intervalMin));
    save(s);
    return pub(s);
  }));
  app.delete('/api/github', wrap(async () => {
    const s = load();
    await sh('gh', ['auth', 'logout', '--hostname', 'github.com']);
    save({ ...s, token: '', login: '', name: '', autoClone: false });
    return pub(load());
  }));
  app.get('/api/github/repos', wrap(async () => {
    const s = load(); if (!s.token) throw new Error('GitHub ist nicht verbunden.');
    const [remote, local] = await Promise.all([listRemote(s), localRepos()]);
    const byFull = new Map(local.filter((l) => l.full).map((l) => [l.full, l.name]));
    return { repos: remote.map((r) => ({ ...r, local: byFull.get(r.full.toLowerCase()) || '' })) };
  }));
  app.get('/api/github/local', wrap(async () => ({ repos: await localRepos() })));
  app.post('/api/github/clone', wrap(async (req) => clone(req.body?.repo, req.body?.dir)));
  app.post('/api/github/pull', wrap(async (req) => {
    const dir = inProject(path.join(projectRoot, String(req.body?.name || '')));
    if (!fs.existsSync(path.join(dir, '.git'))) throw new Error('Kein Git-Repository.');
    return { out: await pull(dir) };
  }));
  app.post('/api/github/sync', wrap(async () => ({ log: await sync(), ...pub(load()) })));
}
