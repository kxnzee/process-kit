'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { transport } = require('./transport');

const isolated = ['-c', 'credential.helper=', '-c', 'credential.useHttpPath=true'];
const cache = 'cache --timeout=90 --socket="$RK_FEEDBACK_SOCKET"';
const base = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir();

function git(args, input) {
  return spawnSync('git', args, { input, encoding: 'utf8', windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000, killSignal: 'SIGKILL' });
}

// Probe the installed build and OS. An empty lookup does not start a daemon.
function issue(address) {
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol) || url.password || url.search || url.hash ||
      url.pathname === '/' || /[\s\\]/.test(address)) return 'check-address';
  if (url.protocol === 'https:') {
    const ssl = git(['config', '--type=bool', '--get-urlmatch', 'http.sslVerify', address]);
    if (process.env.GIT_SSL_NO_VERIFY || !(ssl.status === 1 || (ssl.status === 0 && ssl.stdout.trim() === 'true'))) {
      return 'insecure-https';
    }
  }
  const socket = path.join(base, 'rk-probe-' + require('node:crypto').randomUUID(), 's').split(path.sep).join('/');
  const result = git(['credential-cache', '--socket=' + socket, 'get'], 'protocol=http\nhost=probe.invalid\n\n');
  if (result.status !== 0) return 'cache-unavailable';
}

async function open(address) {
  const problem = issue(address);
  if (problem) throw Object.assign(new Error(), { reason: problem });
  const dir = fs.mkdtempSync(path.join(base, 'rk-c-'));
  // Let Git create the socket directory inside our private folder. Git for Windows
  // 2.45 can fail to start its cache if that directory already exists.
  const folder = path.join(dir, 'git');
  const env = { RK_FEEDBACK_SOCKET: path.join(folder, 's').split(path.sep).join('/') };
  const flags = [...isolated, '-c', 'credential.helper=' + cache, '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true'];
  const input = 'url=' + address + '\n\n';
  function close() {
    git(['credential-cache', '--socket=' + env.RK_FEEDBACK_SOCKET, 'exit']);
    for (const empty of [folder, dir]) {
      try { fs.rmdirSync(empty); } catch { /* Never unlink a live socket. */ }
    }
  }
  let ready = false;
  try {
    const prompt = require('./login-prompt').options(address);
    if (!prompt) throw Object.assign(new Error(), { reason: 'input-unavailable' });
    // Pipe Git's response directly into its private cache. No password enters the Node process.
    const fill = '!git credential fill | git credential-' + cache + ' store';
    const result = await transport([...isolated, ...prompt.flags, '-c', 'alias.rk-input=' + fill, 'rk-input'],
      { env: { ...env, ...prompt.env }, interactive: true, input, timeout: 90000 });
    if (!result.ok) throw Object.assign(new Error(), { reason: 'login-incomplete' });
    // A cancelled prompt may leave the last command in the pipeline successful.
    const check = await transport([...flags, '-c', 'alias.rk-check=!git credential fill >/dev/null', 'rk-check'],
      { env, input, timeout: 5000 });
    if (!check.ok) throw Object.assign(new Error(), { reason: 'login-incomplete' });
    ready = true;
    return { flags, env, close };
  } finally { if (!ready) close(); }
}

module.exports = { issue, open };
