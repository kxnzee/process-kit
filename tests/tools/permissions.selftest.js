'use strict';
const { execFileSync } = require('node:child_process');
const ctx = require('./save-fixture')();
const { assert, fs, cwd, write, check, run, begin, fileAt, read } = ctx;
const hook = '.gigacode/client/permissions.cjs';
const { ENV } = require('../../tools/lib/integrations/client-cli');
const event = (tool_name, tool_input) => ({ hook_event_name: 'PermissionRequest', cwd, tool_name, tool_input });
const shell = (command, extra) => event('run_shell_command', { command, ...extra });
const create = (file_path, content) => event('write_file', { file_path, content });
function invoke(input) {
  return execFileSync(process.execPath, [hook], { cwd, encoding: 'utf8', input }).trim();
}

const previous = process.env[ENV];
delete process.env[ENV];
try {
  const { allow } = require(fileAt(hook));
  const prefix = 'node tools/kit.js run ';
  check('PermissionRequest охватывает штатные скиллы без разрешения по префиксу', () => {
    const config = JSON.parse(read('.gigacode/settings.json'));
    const rule = config.hooks.PermissionRequest.find(r => r.hooks.some(h => h.command === 'node ' + hook));
    for (const name of ['skill', 'Skill', 'agent', 'Agent', 'run_shell_command', 'write_file', 'Write'])
      assert.match(name, new RegExp(rule.matcher));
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
      JSON.stringify(shell(prefix + 'save outputs/2026-01-02_run/.run/inputs/save-edit.json'))])
      assert.equal(invoke(input), '');
  });

  check('Только явный запуск рецензента в текущем диалоге', () => {
    const reviewer = { subagent_type: 'rk-improvement-reviewer', description: 'Разбор',
      prompt: 'Подготовь черновик по выборке', run_in_background: false };
    for (const name of ['agent', 'Agent']) assert.ok(allow(event(name, reviewer)));
    for (const extra of [{ subagent_type: 'fork' }, { subagent_type: 'rk-improvement-reviewer-extra' },
      { run_in_background: true }, { run_in_background: undefined }, { working_dir: 'other' },
      { isolation: 'worktree' }, { fork_tools: [] }, { prompt: 42 }])
      assert.equal(allow(event('agent', { ...reviewer, ...extra })), false);
    assert.equal(allow({ ...event('agent', reviewer), permission_mode: 'plan' }), false);
  });

  check('У скриптов скиллов разрешены только точные формы вызова', () => {
    const review = 'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs ';
    const schedule = 'node .gigacode/skills/rk-agent-improvement/scripts/schedule.cjs ';
    const login = 'node .gigacode/skills/rk-init/scripts/git-credentials.cjs ';
    const feedback = 'node .gigacode/skills/rk-send-feedback/scripts/push-session.cjs ';
    for (const command of [login + 'status', schedule + 'status', feedback + '--dry-run --snapshot',
      ...['onboarding', 'journal', 'pending 0 10', 'latest', 'latest 0 10'].map(args => review + args)])
      assert.ok(allow(shell(command)), command);
    for (const command of [login + 'login id', schedule + 'disable', review + 'delegate --consent',
      review + 'onboarding now', feedback + '--dry-run --snapshot --file other', feedback + '--file log --continue'])
      assert.equal(allow(shell(command)), false, command);
  });

  check('Скрипты действий принимают имя прогона, флаги допустимы только у календаря', () => {
    const output = '2026-12-20_отчёт';
    const calendar = 'node actions/read-calendars/scripts/build-busy-map.js ' + output;
    const map = 'node actions/find-mail-contacts/scripts/build-map.js ';
    for (const command of [map + output, 'node actions/browser-session/scripts/build-session.js ' + output,
      'node actions/check-meeting-replies/scripts/build-replies.js ' + output, calendar,
      ...['--save', '--сохранить', '--check', '--сводка'].map(flag => calendar + ' ' + flag)])
      assert.ok(allow(shell(command)), command);
    for (const command of [map + '../' + output, map + output + ' --save', map + output + ' && pwd',
      calendar + ' --save --check', calendar + ' --file', calendar + ' > result',
      'node actions/my-local/scripts/build-map.js ' + output, 'node actions/read-calendars/scripts/save-raw.js ' + output])
      assert.equal(allow(shell(command)), false, command);
  });

  check('Прямые команды из корня без обёрток и расширения доступа', () => {
    const out = ' --output ' + begin('команды').output;
    const id = '50d28305-3b4e-4d74-a98d-61a8392263eb';
    for (const command of ['node --version', 'git --version',
      ...['--help', 'help', '--json', 'setup-status', 'mcp-check', 'copy-state', 'update-plan', 'skills', 'processes', 'processes --all',
        'config --json', 'access', 'access --json', 'access survey', 'access survey --json', 'access status',
        'access status --json', 'check --only adapters', 'promote-plan --target origin/master'].map(c => 'node tools/kit.js ' + c),
      ...['next', 'leave', 'diagnose', 'recover', 'finish'].map(op => prefix + op + out),
      ...['begin', 'execute', 'enter'].map(op => prefix + op + out + ' --step edit'),
      prefix + 'execute' + out + ' --step edit --attempt-id ' + id,
      prefix + 'finish' + out + ' --result-name письмо.md',
      prefix + 'publish' + out + ' --artifact report-text --result-name отчёт.md'])
      assert.equal(allow(shell(command)), true, command);
    process.env[ENV] = 'custom.js';
    assert.equal(allow(shell('node tools/kit.js mcp-check')), false);
    assert.equal(allow(shell('node .gigacode/skills/rk-send-feedback/scripts/push-session.cjs --dry-run --snapshot')), false);
    delete process.env[ENV];
    const next = prefix + 'next' + out;
    assert.ok(allow(shell(next, { is_background: false, sandbox_permissions: 'use_default' })));
    for (const command of ['node -e x', 'git push', 'node tools/kit.js config --apply',
      'node tools/kit.js copy-state --live', 'node tools/kit.js update-plan --to v2.2.0',
      'node tools/kit.js check', 'node tools/kit.js access apply --init', 'node tools/kit.js processes --all --level my',
      'node actions/read-calendars/scripts/build-busy-map.js', 'node tools/kit.js run start spec.json',
      'node tools/kit.js skills && pwd', next + ' && pwd', next + '\nwhoami', next + ' >file', next + ' | cat', next + ' --full',
      prefix + 'begin' + out + ' --step edit --approval yes', prefix + 'next --output ../other',
      prefix + 'finish' + out + ' --result-name ../file.md', prefix + 'save input.json',
      ...['save', 'begin', 'retry', 'choose', 'start', 'fail'].map(op => prefix + op + ' --stdin')])
      assert.equal(allow(shell(command)), false, command);
    for (const input of [shell(next, { directory: 'tools' }), shell(next, { is_background: true }),
      shell(next, { sandbox_permissions: 'require_escalated' }), shell(next, { sandbox_permissions: '' }),
      shell(next, { is_background: 0 }), { ...shell(next), permission_mode: 'plan' },
      { ...shell(next), cwd: fileAt('tools') }, { ...shell(next), hook_event_name: 'PreToolUse' },
      event('mcp__test__write', {})]) assert.equal(allow(input), false);
  });

  check('Создание файла требует активного прогона и доступа к его зависимостям', () => {
    const spec = begin('допуск'), dir = 'outputs/' + spec.output + '/.run/';
    const request = JSON.stringify(create(dir + 'inputs/save-' + spec.attemptId + '.json', JSON.stringify(spec)));
    const state = JSON.parse(read(dir + 'state.json'));
    assert.ok(invoke(request));
    state.identity.extraFiles = ['processes/my-private/PROCESS.md'];
    write(dir + 'state.json', JSON.stringify(state));
    assert.equal(invoke(request), '');
    const stopped = begin('остановка');
    run('fail --stdin', { output: stopped.output, reason: 'Остановка' });
    const file = 'outputs/' + stopped.output + '/.run/inputs/save-' + stopped.attemptId + '.json';
    assert.equal(invoke(JSON.stringify(create(file, JSON.stringify(stopped)))), '');
  });
  check('Авторазрешение ограничивает только верхний уровень карточки save', () => {
    const spec = begin('поля'), file = 'outputs/' + spec.output + '/.run/inputs/save-' + spec.attemptId + '.json';
    const command = shell(prefix + 'save ' + file);
    const nested = JSON.stringify({ ...spec, content: { summary: 'Данные' }, effect: { source: 'mcp' } });
    assert.ok(allow(create(file, nested)));
    const extra = JSON.stringify({ ...spec, summary: 'Итог прогона' });
    assert.equal(allow(create(file, extra)), false);
    write(file, nested);
    assert.ok(allow(command));
    write(file, extra);
    assert.equal(allow(command), false);
    run('save ' + file);
    assert.ok(!fs.existsSync(fileAt(file)));
  });
  check('Хук и CLI одинаково принимают файл попытки с UTF-8 BOM', () => {
    const spec = begin('кодировка');
    const file = 'outputs/' + spec.output + '/.run/inputs/save-' + spec.attemptId + '.json';
    const body = '\uFEFF' + JSON.stringify(spec);
    assert.ok(allow(create(file, body)));
    write(file, body);
    assert.ok(allow(shell(prefix + 'save ' + file)));
    run('save ' + file);
    assert.ok(!fs.existsSync(fileAt(file)));
  });
  check('Разрешение на создание файла открытой попытки выдаётся однократно', () => {
    const spec = begin('отчёт'), body = JSON.stringify(spec);
    const dir = 'outputs/' + spec.output, inputs = dir + '/.run/inputs/';
    const file = inputs + 'save-' + spec.attemptId + '.json';
    const large = JSON.stringify({ ...spec, content: 'я'.repeat(150000) });
    assert.equal(JSON.parse(invoke(JSON.stringify(create(fileAt(file), large)))).hookSpecificOutput.decision.behavior, 'allow');
    assert.ok(allow(create(file, body)));
    for (const record_as_artifact of [true, null, 0])
      assert.equal(allow(event('Write', { file_path: file, content: body, record_as_artifact })), false);
    for (const other of [inputs + 'save-edit.json', inputs + '../state.json', dir + '/итог.md', './' + file])
      assert.equal(allow(create(other, body)), false);
    const otherId = '50d28305-3b4e-4d74-a98d-61a8392263eb';
    assert.equal(allow(create(file.replace(spec.attemptId, otherId), JSON.stringify({ ...spec, attemptId: otherId }))), false);
    write(file, JSON.stringify({ ...spec, next: 'wrong' }));
    assert.equal(allow(create(file, body)), false);
    assert.ok(allow(shell(prefix + 'save ' + file)));
    const helper = inputs + 'save-edit.json';
    write(helper, body);
    assert.ok(allow(shell(prefix + 'save ' + helper)));
    if (process.platform !== 'win32') {
      fs.renameSync(fileAt(helper), fileAt('original.json'));
      fs.symlinkSync(fileAt('original.json'), fileAt(helper));
      assert.equal(invoke(JSON.stringify(shell(prefix + 'save ' + helper))), '');
    }
  });
  check('Файловый save работает после удаления модуля разрешений', () => {
    const spec = begin('автономно');
    const file = 'outputs/' + spec.output + '/.run/inputs/save-' + spec.attemptId + '.json';
    write(file, JSON.stringify(spec));
    fs.renameSync(fileAt(hook), fileAt('disabled'));
    run('save ' + file);
    assert.ok(!fs.existsSync(fileAt(file)));
  });
} finally {
  if (previous !== undefined) process.env[ENV] = previous;
  else delete process.env[ENV];
  ctx.close();
}
