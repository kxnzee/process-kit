'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { hash } = require('../../../../tools/lib/runtime/run-storage');
const prompt = require('../../../../tools/lib/git/login-prompt');
const { transport, retryRead } = require('../../../../tools/lib/git/transport');

function git(...args) {
  const result = spawnSync('git', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, killSignal: 'SIGKILL',
  });
  if (result.status === 1 && args[0] === 'config' && (args.includes('--get-urlmatch') || args.includes('--get-all'))) return null;
  if (result.status !== 0) throw new Error('git-config');
  return result.stdout.replace(/\r?\n$/, '');
}

// Inspect the executable search path without running any user-defined helper.
function installed(name, directories) {
  const file = 'git-credential-' + name + (process.platform === 'win32' ? '.exe' : '');
  return directories.some(dir => {
    if (!path.isAbsolute(dir)) return false;
    try {
      const candidate = path.join(dir, file);
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch { return false; }
  });
}

function inspectSavedLogin(address, execPath) {
  const setting = key => git('config', '--get-urlmatch', key, address);
  const configured = setting('credential.helper');
  // --get-urlmatch returns only one value. Git also invokes earlier helpers,
  // up to the last empty entry which explicitly resets the chain.
  const helpers = (git('config', '--get-all', 'credential.helper') || '').split(/\r?\n/);
  const chain = helpers.slice(helpers.lastIndexOf('') + 1);
  if (configured && !chain.includes(configured)) chain.push(configured);
  const plaintext = chain.some(name => /^store(?:\s|$)/.test(name));
  const native = { win32: 'wincred', darwin: 'osxkeychain', linux: 'libsecret' }[process.platform];
  const store = (process.env.GCM_CREDENTIAL_STORE || setting('credential.credentialStore') || '').toLowerCase();
  const gcmStore = { win32: 'wincredman', darwin: 'keychain', linux: 'secretservice' }[process.platform];
  const choices = [];
  if (gcmStore && (store === gcmStore || (!store && process.platform !== 'linux'))) {
    choices.push('manager', 'manager-core');
  }
  if (native) choices.push(native);
  // Never replace, execute or print an arbitrary configured helper (it can be a shell command).
  const custom = chain.length > 1 || chain.some(name => !choices.includes(name));
  const dirs = [execPath, ...(process.env.PATH || '').split(path.delimiter)];
  // Git for Windows adds mingw64/bin to its own PATH, which Node may not inherit.
  if (process.platform === 'win32') dirs.push(path.resolve(execPath, '../../bin'));
  const helper = custom ? undefined : (configured ? [configured] : choices).find(name => installed(name, dirs));
  const state = custom ? (plaintext ? 'plaintext' : 'custom') :
    !helper ? 'unavailable' : configured ? 'configured' : 'offer';
  return { state, helper, store };
}

function inspect() {
  if (!git('remote').split(/\r?\n/).includes('origin')) return { state: 'skip' };
  const address = git('remote', 'get-url', '--all', 'origin');
  if (/[\r\n]/.test(address) || address !== git('remote', 'get-url', '--push', '--all', 'origin')) {
    return { state: 'different-destinations' };
  }
  if (!/^https?:\/\//i.test(address)) return { state: 'skip' };
  const url = new URL(address);
  if (url.password || url.search || url.hash || url.pathname === '/' || /[\s\\]/.test(address)) {
    return { state: 'check-address' };
  }
  if (url.protocol === 'http:') return { state: 'skip' };
  if (process.env.GIT_SSL_NO_VERIFY || git('config', '--type=bool', '--get-urlmatch', 'http.sslVerify', address) === 'false') {
    return { state: 'insecure-https' };
  }

  const dir = git('rev-parse', '--absolute-git-dir');
  const { state, helper, store } = inspectSavedLogin(address, git('--exec-path'));
  const host = url.host;
  const hasInput = Boolean(prompt.options(address));
  const id = hash(JSON.stringify([dir, address, helper, state, store, process.env.QWEN_CODE_SESSION_ID, hasInput]));
  const save = 'Сохранить вход на этом компьютере. Он будет доступен и для других копий на этом сервере';
  const actions = [];
  const canPrompt = helper && (hasInput || helper.startsWith('manager'));
  if (state === 'offer' && canPrompt) actions.push({ action: 'apply', text: save });
  if (state === 'configured' && canPrompt) actions.push({ action: 'login', text: 'Восстановить сохранённый вход на этом компьютере' });
  const question = actions.length ? ['Как вы хотите входить на ' + host + '?',
    ...actions.map((item, index) => (index + 1) + '. ' + item.text + '.'),
    (actions.length + 1) + '. Пропустить.'].join('\n') : undefined;
  const summary = {
    configured: 'Вход на ' + host + ' уже настроен.',
    custom: 'Для этого сервера уже выбран способ входа.',
    plaintext: 'В текущих настройках пароль может сохраняться открытым текстом.',
  }[state] || question || 'Сейчас вход недоступен. Вы можете продолжать работу с личной копией.';
  return { state, helper, host, id, summary,
    choices: question ? [...actions.map(item => item.action), 'skip'] : [],
    recovery: state === 'offer' || state === 'unavailable' ? undefined : question, address };
}

// Verify the approved helper without prompting. Success on a public read
// alone is not proof that the next authenticated operation can reuse a login.
async function signIn(address, helper, interactive) {
  const flags = ['-c', 'credential.helper=', '-c', 'credential.helper=' + helper,
    '-c', 'http.sslVerify=true', '-c', 'http.followRedirects=false',
    '-c', 'http.proactiveAuth=auto', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always'];
  const input = 'url=' + address + '\n\n';
  const read = ['ls-remote', '--', 'origin', 'HEAD'];
  async function verify() {
    const result = await retryRead(() => transport([...flags, ...read]));
    if (!result.ok) return result;
    const saved = await transport([...flags, '-c', 'alias.rk-saved=!git credential fill >/dev/null', 'rk-saved'], { input });
    return saved.ok ? result : saved;
  }
  const before = await verify();
  if (!interactive || before.ok || before.reason !== 'git-auth') return { ...before, loginStarted: false };

  // Git stores the credential only after a successful authenticated request.
  const inputOptions = helper.startsWith('manager') ? { flags: [], env: {} } : prompt.options(address);
  if (!inputOptions) return { ok: false, reason: 'input-unavailable' };
  const login = await transport([...flags, ...inputOptions.flags, ...read],
    { interactive: true, env: inputOptions.env, timeout: 90000 });
  if (!login.ok && !['git-timeout', 'git-network'].includes(login.reason)) return login;
  return verify();
}

async function main(args) {
  const [action, id] = args;
  const { address, ...plan } = inspect();
  if (action === 'status' && args.length === 1) return plan;
  // The agent asks the user. Bind that choice to the same repository, endpoint and helper.
  if (!plan.id || args.length !== 2 || id !== plan.id) return { state: 'refresh' };
  if (!plan.helper || (action === 'verify' ? plan.state !== 'configured' :
    !['apply', 'login'].includes(action) || !plan.choices.includes(action))) {
    return { state: 'refresh' };
  }
  if (action === 'apply') {
    const url = new URL(address);
    git('config', '--local', '--add', 'credential.' + url.origin + url.pathname + '.helper', plan.helper);
  }
  const changed = action === 'apply';
  // If the local write succeeded, never lose that fact to a later check.
  try {
    const current = inspect();
    if (current.state !== 'configured' || current.helper !== plan.helper || current.address !== address) {
      return { state: 'refresh', changed };
    }
    const result = await signIn(address, plan.helper, action !== 'verify');
    return { state: 'configured', helper: plan.helper, changed, readVerified: result.ok,
      cause: result.reason, retried: result.retried, loginStarted: result.loginStarted ?? (action !== 'verify') };
  } catch {
    return { state: 'check-config', changed, readVerified: false };
  }
}

main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
  console.log(JSON.stringify({ state: 'check-config' }));
  process.exitCode = 1;
});
