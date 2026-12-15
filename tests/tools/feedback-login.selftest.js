'use strict';

const { spawnSync } = require('node:child_process');
const { tmp, close, fs, path, assert } = require('../fixture')({ copy: false });
const login = require('../../tools/lib/git/feedback-login');

async function verify() {
  const script = path.join(tmp, 'ask.sh');
  const log = path.join(tmp, 'questions');
  fs.writeFileSync(script, '#!/bin/sh\necho asked >> "$TEST_LOG"\ncase "$1" in *Username*) echo trial;; *Password*) echo fixture;; *) exit 1;; esac\n', { mode: 0o700 });
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'global'), GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: script.replaceAll('\\', '/'), TEST_LOG: log.replaceAll('\\', '/'),
  });
  delete process.env.GIT_SSL_NO_VERIFY;
  for (const url of ['https://example.invalid/team.git', 'http://example.invalid:8080/team.git']) {
    fs.writeFileSync(log, '');
    const active = await login.open(url);
    const lookup = address => spawnSync('git', [...active.flags, 'credential', 'fill'], {
      env: { ...process.env, ...active.env, GIT_ASKPASS: '', SSH_ASKPASS: '' },
      input: 'url=' + address + '\n\n', timeout: 5000, encoding: 'utf8',
    });
    try {
      assert.ok(!JSON.stringify(active).includes('password=fixture'));
      for (let i = 0; i < 3; i++) {
        const result = lookup(url);
        assert.equal(result.status, 0);
        assert.match(result.stdout, /^password=fixture$/m);
      }
      assert.equal(lookup(url + '-other').status, 128);
      assert.equal(lookup(url.replace(/^https?/, url.startsWith('http:') ? 'https' : 'http')).status, 128);
      assert.equal(fs.readFileSync(log, 'utf8').trim().split(/\s+/).length, 2);
    } finally { active.close(); }
    assert.equal(lookup(url).status, 128);
    console.log('✓ single Git login for one operation, scoped and closed: ' + url);
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; }).finally(close);
