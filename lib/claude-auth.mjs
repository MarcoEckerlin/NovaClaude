// Connect Claude (subscription) from the web UI: drives `claude setup-token` in a pseudo-terminal,
// hands the sign-in link to the browser, feeds the pasted code back and stores the resulting token.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const CLAUDE = process.env.CW_CLAUDE_BIN || '/home/claude/.local/bin/claude';
const ENV_FILE = process.env.CW_ENV_FILE || '/etc/claude-web/env';
const strip = (s) => s.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]/g, '');

let flow = null; // { proc, out, url, state, error, timer }
let authError = '';

function stop() {
  if (!flow) return;
  clearTimeout(flow.timer);
  try { flow.proc.kill('SIGKILL'); } catch { /* gone */ }
  flow = null;
}

function saveToken(token) {
  let lines = [];
  try { lines = fs.readFileSync(ENV_FILE, 'utf8').split('\n').filter((l) => !/^#?\s*CLAUDE_CODE_OAUTH_TOKEN=/.test(l)); } catch { /* new file */ }
  while (lines.length && !lines.at(-1)) lines.pop();
  lines.push(`CLAUDE_CODE_OAUTH_TOKEN=${token}`, '');
  fs.writeFileSync(ENV_FILE, lines.join('\n'), { mode: 0o600 });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = token; // new chats use it right away, no restart needed
  authError = '';
}

function start() {
  stop();
  const proc = spawn('script', ['-qfec', `stty cols 2000 rows 50; exec ${CLAUDE} setup-token`, '/dev/null'], {
    env: { ...process.env, TERM: 'xterm-256color', BROWSER: '/bin/true' },
  });
  const f = { proc, out: '', url: '', state: 'starting', error: '' };
  flow = f;
  f.timer = setTimeout(() => { if (flow === f) { f.state = 'error'; f.error = 'Zeit abgelaufen – bitte neu starten.'; stop(); } }, 10 * 60 * 1000);
  const onData = (d) => {
    f.out = (f.out + strip(d.toString())).slice(-20000);
    if (!f.url) {
      const m = f.out.match(/https:\/\/\S*oauth\/authorize\S+/);
      if (m) { f.url = m[0]; f.state = 'waiting'; }
    }
    const tok = f.out.match(/sk-ant-oat[\w-]{20,}/);
    if (tok && f.state !== 'done') {
      try { saveToken(tok[0]); f.state = 'done'; } catch (e) { f.state = 'error'; f.error = `Token nicht gespeichert: ${e.message}`; }
      setTimeout(() => { if (flow === f) { clearTimeout(f.timer); try { proc.kill(); } catch { /* gone */ } } }, 1000);
    } else if (f.state === 'checking' && /OAuth error|error:|wasn't accepted|failed/i.test(f.out.slice(f.mark))) {
      f.state = 'error'; f.error = 'Der Code wurde nicht akzeptiert. Bitte neu starten und den Code vollständig kopieren.';
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', () => {
    if (flow !== f) return;
    if (!['done', 'error'].includes(f.state)) { f.state = 'error'; f.error = 'Anmeldung abgebrochen.' + (f.state === 'checking' ? ' Der Code war vermutlich falsch oder abgelaufen.' : ''); }
    clearTimeout(f.timer);
  });
  proc.on('error', (e) => { f.state = 'error'; f.error = e.message; });
}

const view = () => (flow ? { state: flow.state, url: flow.url, error: flow.error } : { state: 'idle' });

// Called for every chat result/error; remembers whether the last run failed because of the login.
export function noteRunResult(ok, text) {
  if (ok) { authError = ''; return; }
  if (/oauth token|authentication_error|invalid api key|\/login|401|token has expired|not logged in|revoked/i.test(String(text || ''))) authError = String(text).slice(0, 300);
}
export const claudeAuthError = () => authError;

export function claudeAuthRoutes(app) {
  app.get('/api/claude-auth', (req, res) => res.json({ ...view(), authError, hasToken: !!process.env.CLAUDE_CODE_OAUTH_TOKEN }));
  app.post('/api/claude-auth/start', (req, res) => {
    start();
    // Wait briefly for the link so the UI can show it in one go.
    const t0 = Date.now();
    const poll = () => (flow?.url || flow?.state === 'error' || Date.now() - t0 > 20000 ? res.json(view()) : setTimeout(poll, 200));
    poll();
  });
  app.post('/api/claude-auth/code', (req, res) => {
    // Accept the full callback URL too: take the code parameter (it may carry "#state").
    let code = String(req.body?.code || '').trim();
    const m = code.match(/[?&]code=([^&\s]+)/);
    if (m) code = decodeURIComponent(m[1]);
    if (!code || code.length > 500 || /\s/.test(code)) return res.status(400).json({ error: 'Bitte den Code aus dem Browser einfügen.' });
    if (!flow || flow.state !== 'waiting') return res.status(409).json({ error: 'Kein Anmeldevorgang aktiv – bitte neu starten.' });
    flow.state = 'checking';
    flow.mark = flow.out.length;
    flow.proc.stdin.write(code);
    setTimeout(() => flow?.proc.stdin.write('\r'), 300);
    const f = flow, t0 = Date.now();
    const poll = () => (f.state !== 'checking' || Date.now() - t0 > 30000 ? res.json(f === flow ? view() : { state: f.state, error: f.error }) : setTimeout(poll, 300));
    poll();
  });
  app.post('/api/claude-auth/cancel', (req, res) => { stop(); res.json(view()); });
}
