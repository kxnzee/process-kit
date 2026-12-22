'use strict';
const { execFileSync } = require('node:child_process');
const ctx = require('../fixture')({ prefix: 'rk permissions ' });
const { assert, fs, path, tmp, write, check } = ctx;
const cwd = fs.realpathSync(tmp);
const fileAt = file => path.join(cwd, file);
const hook = '.gigacode/client/permissions.cjs';
const { ENV } = require('../../tools/lib/integrations/client-cli');
const event = (tool_name, tool_input) => ({ hook_event_name: 'PermissionRequest', cwd, tool_name, tool_input });
const shell = (command, extra) => event('run_shell_command', { command, ...extra });
function invoke(input) {
  return execFileSync(process.execPath, [hook], { cwd, encoding: 'utf8', input }).trim();
}

const previous = process.env[ENV];
delete process.env[ENV];
try {
  const { allow } = require(fileAt(hook));
  check('PermissionRequest охватывает штатные скиллы без разрешения по префиксу', () => {
    const config = JSON.parse(fs.readFileSync(fileAt('.gigacode/settings.json'), 'utf8'));
    const rule = config.hooks.PermissionRequest.find(r => r.hooks.some(h => h.command === 'node ' + hook));
    const matcher = new RegExp(rule.matcher);
    for (const name of ['skill', 'Skill', 'run_shell_command']) assert.match(name, matcher);
    for (const name of ['agent', 'Agent', 'write_file', 'Write']) assert.doesNotMatch(name, matcher);
    write('.gigacode/skills/rk-local/SKILL.md', 'local');
    write('.gigacode/skills/.DS_Store', '');
    const permitted = fs.readdirSync(fileAt('.gigacode/skills')).filter(skill => allow(event('skill', { skill })));
    assert.equal(permitted.length, 16, permitted.join(', '));
    assert.ok(permitted.includes('rk-update'));
    for (const skill of permitted) assert.ok(fs.existsSync(fileAt('.gigacode/skills/' + skill + '/SKILL.md')), skill);
    for (const skill of ['rk-local', 'rk-init-extra', 'my-mentor'])
      assert.equal(allow(event('skill', { skill })), false);
    assert.ok(allow(event('Skill', { skill: 'rk-mentor', args: 'Как запустить процесс?' })));
    for (const extra of [{ args: {} }, { command: 'git push' }, { unknown: true }])
      assert.equal(allow(event('skill', { skill: 'rk-init', ...extra })), false);
    assert.deepEqual(JSON.parse(invoke(JSON.stringify(event('skill', { skill: 'rk-init' })))), {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
    });
    for (const input of ['{', JSON.stringify(event('skill', { skill: 'rk-init-extra' })),
      JSON.stringify(event('write_file', { file_path: 'file.txt', content: 'text' })),
      JSON.stringify(shell('node tools/kit.js run save outputs/2026-01-02_run/.run/inputs/save-edit.json'))])
      assert.equal(invoke(input), '');
  });

  check('У скриптов скиллов разрешены только точные формы вызова', () => {
    const review = 'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs ';
    const schedule = 'node .gigacode/skills/rk-agent-improvement/scripts/schedule.cjs ';
    const login = 'node .gigacode/skills/rk-init/scripts/git-credentials.cjs ';
    const feedback = 'node .gigacode/skills/rk-send-feedback/scripts/push-session.cjs ';
    for (const command of [login + 'status', schedule + 'status',
      ...['journal', 'pending 0 10', 'latest', 'latest 0 10'].map(args => review + args)])
      assert.ok(allow(shell(command)), command);
    for (const command of [login + 'login id', schedule + 'disable', review + 'delegate --consent',
      review + 'onboarding', feedback + '--dry-run --snapshot', feedback + '--file log --continue'])
      assert.equal(allow(shell(command)), false, command);
  });

  check('Прямые команды из корня без обёрток и расширения доступа', () => {
    for (const command of ['node --version', 'git --version',
      ...['--help', 'help', '--json', 'setup-status', 'mcp-check', 'copy-state', 'update-plan', 'skills', 'processes', 'processes --all',
        'config --json', 'access', 'access --json', 'access survey', 'access survey --json', 'access status',
        'access status --json', 'check --only adapters', 'promote-plan --target origin/master'].map(c => 'node tools/kit.js ' + c)])
      assert.ok(allow(shell(command)), command);
    process.env[ENV] = 'custom.js';
    assert.equal(allow(shell('node tools/kit.js mcp-check')), false);
    delete process.env[ENV];
    const basic = 'node tools/kit.js skills';
    assert.ok(allow(shell(basic, { directory: cwd, is_background: false, sandbox_permissions: 'use_default' })));
    for (const command of ['node -e x', 'git push', 'node tools/kit.js config --apply',
      'node tools/kit.js copy-state --live', 'node tools/kit.js update-plan --to v2.2.0',
      'node tools/kit.js check', 'node tools/kit.js access apply --init', 'node tools/kit.js processes --all --level my',
      'node actions/read-calendars/scripts/build-busy-map.js 2026-12-20_report',
      'node tools/kit.js run next --output 2026-12-20_report', 'node tools/kit.js run start spec.json',
      basic + ' && pwd', basic + '\nwhoami', basic + ' >file', basic + ' | cat', basic + ' --full'])
      assert.equal(allow(shell(command)), false, command);
    for (const input of [shell(basic, { directory: 'tools' }), shell(basic, { is_background: true }),
      shell(basic, { sandbox_permissions: 'require_escalated' }), shell(basic, { sandbox_permissions: '' }),
      shell(basic, { is_background: 0 }), { ...shell(basic), permission_mode: 'plan' },
      { ...shell(basic), cwd: fileAt('tools') }, { ...shell(basic), hook_event_name: 'PreToolUse' },
      event('mcp__test__write', {})]) assert.equal(allow(input), false);
  });
} finally {
  if (previous !== undefined) process.env[ENV] = previous;
  else delete process.env[ENV];
  ctx.close();
}
