'use strict';

const { execFileSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')({ copy: false });
const script = path.join(source, '.gigacode/skills/rk-init/scripts/git-credentials.cjs');
const env = {
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'global'),
  GIT_CONFIG_COUNT: '0', GIT_ALLOW_PROTOCOL: 'file', GIT_EXEC_PATH: path.join(tmp, 'bin'),
  GCM_CREDENTIAL_STORE: { win32: 'wincredman', darwin: 'keychain', linux: 'secretservice' }[process.platform],
};
delete env.GIT_SSL_NO_VERIFY;
delete env.QWEN_CODE_SESSION_ID;
const run = (binary, args) => execFileSync(binary, args, { cwd: tmp, env, encoding: 'utf8', timeout: 10000 }).trim();
const git = (...args) => run('git', args);
const credentials = (...args) => JSON.parse(run(process.execPath, [script, ...args]));
const config = () => fs.readFileSync(path.join(tmp, '.git/config'), 'utf8');
const address = 'https://example.invalid/team/project.git';
const origin = url => git('remote', 'set-url', 'origin', url);

try {
  const helper = 'bin/git-credential-manager' + (process.platform === 'win32' ? '.exe' : '');
  write(helper, '');
  fs.chmodSync(path.join(tmp, helper), 0o755);
  git('init', '-q');
  check('skip SSH and refuse disabled HTTPS certificate checks', () => {
    assert.equal(credentials('status').state, 'skip');
    git('remote', 'add', 'origin', 'git@example.invalid:project.git');
    assert.equal(credentials('status').state, 'skip');
    origin(address);
    git('config', 'http.sslVerify', 'false');
    assert.equal(credentials('status').state, 'insecure-https');
    git('config', '--unset', 'http.sslVerify');
  });
  check('HTTP init skips credential setup, including configured managers and custom helpers', () => {
    origin('http://example.invalid:8080/team/project.git');
    for (const helper of ['', 'manager', 'manager-core', '!echo private-marker']) {
      if (helper) git('config', 'credential.helper', helper);
      const before = config();
      assert.deepEqual(credentials('status'), { state: 'skip' });
      assert.equal(credentials('once', 'obsolete').state, 'refresh');
      assert.equal(config(), before);
    }
    git('config', '--unset', 'credential.helper');
    origin('http://user:private-marker@example.invalid/repo');
    assert.deepEqual(credentials('status'), { state: 'check-address' });
    origin(address);
  });
  check('preserve custom settings and keep sensitive values out of the result', () => {
    git('config', 'credential.helper', '!echo private-marker');
    const custom = credentials('status');
    assert.equal(custom.state, 'custom');
    assert.ok(!JSON.stringify(custom).includes('private-marker'));
    assert.equal(credentials('apply', custom.id).state, 'refresh');
    git('config', 'credential.helper', 'store');
    assert.equal(credentials('status').state, 'plaintext');
    git('config', '--add', 'credential.helper', 'manager');
    assert.equal(credentials('status').state, 'plaintext');
    git('config', '--add', 'credential.helper', '');
    git('config', '--add', 'credential.helper', 'manager');
    assert.equal(credentials('status').state, 'configured');
    git('config', '--unset-all', 'credential.helper');
    origin('https://user:private-marker@example.invalid/repo');
    assert.deepEqual(credentials('status'), { state: 'check-address' });
    origin(address);
  });
  check('status is read-only and an old offer cannot change a different origin', () => {
    const before = config();
    const plan = credentials('status');
    assert.equal(plan.state, 'offer');
    assert.equal(plan.helper, 'manager');
    assert.equal(credentials('apply').state, 'refresh');
    assert.deepEqual(plan.choices, ['apply', 'skip']);
    assert.ok(!/manager|wincred|osxkeychain|libsecret|credential-cache/i.test(plan.summary));
    assert.equal(credentials('verify', plan.id).state, 'refresh');
    env.QWEN_CODE_SESSION_ID = 'another-dialog';
    assert.equal(credentials('apply', plan.id).state, 'refresh');
    delete env.QWEN_CODE_SESSION_ID;
    assert.equal(config(), before);
    origin(address + '-other');
    const changed = config();
    assert.equal(credentials('apply', plan.id).state, 'refresh');
    assert.equal(config(), changed);
    origin(address);
  });
  check('only the approved URL gets a local helper, blocked network does not imply verified access', () => {
    const plan = credentials('status');
    const applied = credentials('apply', plan.id);
    assert.equal(applied.changed, true);
    assert.equal(applied.readVerified, false);
    assert.equal(git('config', '--local', '--get-all', 'credential.' + address + '.helper'), 'manager');
    assert.equal(fs.existsSync(env.GIT_CONFIG_GLOBAL), false);
    const before = config();
    const current = credentials('status');
    assert.equal(current.state, 'configured');
    assert.deepEqual(current.choices, ['login', 'skip']);
    const checked = credentials('verify', current.id);
    assert.equal(checked.loginStarted, false);
    assert.equal(checked.changed, false);
    assert.equal(checked.readVerified, false);
    assert.equal(credentials('apply', plan.id).state, 'refresh');
    assert.equal(config(), before);
    origin(address + '-other');
    assert.equal(credentials('status').state, 'offer');
  });
} finally { close(); }
