'use strict';

const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// Git errors may contain credential-bearing URLs or helper output. Only return a category.
function failure(stderr, out) {
  // Only Git's porcelain rejection proves that the remote refused this ref.
  if (/^!\t[^\t]+\t\[rejected\] \((?:fetch first|non-fast-forward)\)\r?$/m.test(out)) return 'git-rejected';
  if (/SSL certificate|certificate (verify|problem|chain)|SSL peer|SEC_E_UNTRUSTED_ROOT|self.signed/i.test(stderr)) return 'git-certificate';
  if (/returned error: 403|access forbidden|permission to .* denied/i.test(stderr)) return 'git-forbidden';
  if (/authentication failed|unable to get password from user|could not read (username|password)|returned error: 401/i.test(stderr) ||
      /terminal prompts disabled|interactiv(e|ity).*disabled|prompting.*disabled|permission denied \(publickey|user cancel/i.test(stderr)) return 'git-auth';
  if (/returned error: (?:502|503|504)|could not resolve|failed to connect|connection (reset|refused|timed out)|network is unreachable|operation timed out/i.test(stderr)) return 'git-network';
  return 'git-failed';
}

// Only a separately approved sign-in may open a GUI. Background tools have no usable terminal.
function transport(args, { cwd, interactive = false, timeout = 20000, env: extra, input } = {}) {
  if (timeout <= 0) return Promise.resolve({ ok: false, reason: 'git-timeout' });
  const env = { ...process.env, ...extra, LC_ALL: 'C' };
  const terminal = interactive && process.stdin.isTTY && env.GIT_TERMINAL_PROMPT !== '0';
  if (!terminal) env.GIT_TERMINAL_PROMPT = '0';
  if (extra?.RK_FEEDBACK_SOCKET) delete env.GIT_SSL_NO_VERIFY;
  const flags = [];
  if (!interactive) {
    Object.assign(env, { GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' });
    flags.push('-c', 'credential.interactive=false', '-c', 'core.askPass=');
  }
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    const child = spawn('git', [...flags, ...args], {
      cwd, env, windowsHide: true, detached: !windows && !terminal,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (input) {
      child.stdin.on('error', () => {}); // Git may exit before reading the URL.
      child.stdin.end(input);
    }
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { if (out.length < 65536) out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err = (err + chunk).slice(-16384); });
    const timer = setTimeout(() => {
      // A transport or credential helper can outlive Git and keep its pipes open.
      if (windows) {
        if (child.exitCode === null && child.pid && process.env.SystemRoot) {
          spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
            { timeout: 2000, windowsHide: true, stdio: 'ignore' });
        }
        child.kill('SIGKILL');
      } else if (terminal) {
        child.kill('SIGKILL');
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ok: false, reason: 'git-timeout' });
    }, timeout);
    child.once('error', () => { clearTimeout(timer); resolve({ ok: false, reason: 'git-failed' }); });
    child.once('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true, out: out.trim() } : { ok: false, reason: failure(err, out) });
    });
  });
}

// Only a noninteractive read may be repeated. Never replay a prompt or a push.
async function retryRead(read) {
  const first = await read();
  if (first.reason !== 'git-network' && first.reason !== 'git-timeout') return first;
  return { ...await read(), retried: true };
}

module.exports = { transport, retryRead };
