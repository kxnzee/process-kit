'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')();
const alias = 'jira-sigma-alias';
const url = 'https://jira.example.invalid';
const profile = { schemaVersion: 2, teamId: null, profile: { name: 'Test', email: 'test@example.invalid' },
  storage: { mode: 'local' }, preferences: { addressAs: 'Test' }, mcpNames: {} };
const settings = { permissions: { allow: ['read'] }, mcpServers: {
  'rk-jira': { httpUrl: url }, unrelated: { httpUrl: 'https://other.invalid' }
} };
const mine = 'config/my/config.json';
const project = '.gigacode/settings.json';
const read = file => fs.readFileSync(path.join(tmp, file), 'utf8');
const env = { ...process.env, GIGACODE_HOME: path.join(tmp, 'fictional-profile') };
delete env.QWEN_CODE_SESSION_ID;
delete env.QWEN_CODE_PROMPT_ID;
function call(...extra) {
  return JSON.parse(execFileSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
    '--service', alias, '--cli', path.join(tmp, 'cli.js'), ...extra], { cwd: tmp, env, encoding: 'utf8' }));
}
function reset(names = {}, stores = []) {
  write(project, JSON.stringify(settings));
  write(mine, JSON.stringify({ ...profile, mcpNames: names, taskStores: stores }));
}
function list(...ready) {
  write('mcp.txt', ['rk-jira', 'one', 'two', 'three'].map(name =>
    ready.includes(name) ? '✓ ' + name + ': Connected' : '✗ ' + name + ': Disconnected').join('\n'));
}
try {
  execFileSync('git', ['init', '-q', '-b', 'my'], { cwd: tmp });
  write('cli.js', "if(process.argv.slice(2).join(' ')!=='mcp list')process.exit(2);process.stdout.write(require('node:fs').readFileSync('mcp.txt'));");
  write('fictional-profile/settings.json', JSON.stringify({ mcpServers: Object.fromEntries(
    ['one', 'two', 'three'].map(name => [name, { env: { JIRA_URL: url, AUX_URL: 'https://' + name + '.invalid' } }])) }));
  check('a working default wins even with a single ready alternative; no file changes', () => {
    reset(); list('rk-jira', 'one');
    const before = [read(mine), read(project)];
    assert.equal(call().decision, 'оставить сервер поставки');
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('a missing client status and an offline inventory never change the configuration', () => {
    reset(); write('mcp.txt', 'status unavailable');
    const before = [read(mine), read(project)];
    assert.equal(call().decision, 'проверить статус клиента');
    list(); const result = call();
    assert.equal(result.nextAction, 'unavailable');
    assert.equal(result.endTurn, true);
    assert.equal(result.server, null);
    assert.equal(result.configuredServer, 'rk-jira');
    assert.deepEqual(result.diagnostic, { server: 'rk-jira', serverState: 'failed', configuration: 'remote', reason: null });
    assert.deepEqual(result.choices, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('only live choices are offered and a formerly ready choice cannot be applied', () => {
    reset(); list('one', 'two');
    const before = [read(mine), read(project)];
    assert.deepEqual(call().choices, ['one', 'two']);
    list('one'); assert.equal(call('--select', 'two').decision, 'выбор устарел');
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('confirmed selection installs the binding and archives only its unused section; retry is a no-op', () => {
    reset(); list('one', 'two');
    const result = call('--select', 'two');
    assert.equal(result.bindingWritten, 'two');
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
    assert.deepEqual(JSON.parse(read(project)), { permissions: settings.permissions, mcpServers: { unrelated: settings.mcpServers.unrelated } });
    assert.deepEqual(JSON.parse(read(mine)), { ...profile, mcpNames: { [alias]: 'two' }, taskStores: [] });
    const before = [read(mine), read(project)];
    const again = call('--select', 'two');
    assert.equal(again.bindingWritten, null);
    assert.deepEqual(again.removedSections, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('cleanup of an existing binding preserves the personal config byte for byte', () => {
    reset({ [alias]: 'two' }); list('two');
    const before = read(mine), result = call();
    assert.equal(result.bindingWritten, null);
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.equal(read(mine), before);
  });
  check('another alias or a literal task store retains the section after binding', () => {
    for (const [names, stores] of [[{'jira-delta-alias': 'rk-jira'}, []], [{}, [{ id: 'desk', mcpServer: 'rk-jira' }]]]) {
      reset(names, stores); list('two');
      const before = read(project), result = call();
      assert.equal(result.bindingWritten, 'two');
      assert.deepEqual(result.removedSections, []);
      assert.equal(read(project), before);
    }
  });
  check('replacing a previously chosen server requires the selection and rechecks it', () => {
    reset({ [alias]: 'one' }); list('two');
    const before = [read(mine), read(project)], result = call();
    assert.equal(result.decision, 'перепривязка: подтвердить замену');
    assert.deepEqual(result.choices, ['two']);
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'two').bindingWritten, 'two');
  });
  check('pending Jira never supplies its URL to a preceding unrelated connected server', () => {
    reset(); const before = [read(mine), read(project)];
    write('mcp.txt', `✓ calendar: node calendar.js (stdio) - Connected\n● rk-jira: ${url} (http) - Pending approval`);
    const result = call();
    assert.equal(result.nextAction, 'request-approval');
    assert.equal(result.server, null);
    assert.deepEqual(result.choices, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('an unreadable profile only matters when an endpoint is still missing', () => {
    const file = 'fictional-profile/settings.json', original = read(file);
    reset();
    try {
      write(file, '{');
      const status = value => {
        write('mcp.txt', '✓ calendar: node calendar.js (stdio) - Connected\n' + value);
        return call().nextAction;
      };
      assert.equal(status('● rk-jira: Pending approval'), 'request-approval');
      assert.equal(status('✓ rk-jira: Unknown'), 'check-client');
      assert.equal(status('✗ rk-jira: Failed'), 'check-profile');
      assert.equal(status('✓ rk-jira: Connected'), 'finish-setup');
      assert.equal(status('✓ alternative: ' + url + ' (http) - Connected'), 'check-profile');
      assert.deepEqual(JSON.parse(read(mine)).mcpNames, {});
    } finally { write(file, original); }
  });
  check('broken receipts protect only managed fields and recover on the next apply', () => {
    reset(); list('rk-jira');
    const session = env.QWEN_CODE_SESSION_ID = 'damaged-state';
    env.QWEN_CODE_PROMPT_ID = 'prompt';
    const receipt = '.git/rockit-access-' + require('../../tools/lib/runtime/run-storage').hash(session) + '.json';
    const edit = (file, patch) => {
      const content = JSON.stringify({ ...JSON.parse(read(file)), ...patch });
      const input = JSON.stringify({ cwd: tmp, session_id: session, hook_event_name: 'PreToolUse', tool_input: { file_path: file, content } });
      const out = execFileSync(process.execPath, [path.join(source, 'tools/lib/config/access-edits.js')],
        { cwd: tmp, env, input, encoding: 'utf8' });
      return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
    };
    try {
      for (const invalid of ['{', '[null]', '{}']) {
        write('.git/rockit-feedback-reviews.json', invalid);
        assert.equal(edit(project, { permissions: {} }), 'deny');
        write(receipt, invalid);
        assert.equal(edit(mine, { preferences: {} }), null);
        assert.equal(edit(mine, { mcpNames: { [alias]: 'two' } }), 'deny');
        assert.equal(call().nextAction, 'finish-setup');
        assert.ok(JSON.parse(read(receipt)).aliases.includes(alias));
        env.QWEN_CODE_PROMPT_ID += 'x';
      }
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('bad --params returns a concise diagnostic without echoing input', () => {
    for (const value of [null, '{PRIVATE_VALUE', '[]']) {
      if (value) write('invalid.json', value);
      const run = spawnSync(process.execPath,
        [path.join(source, 'tools/kit.js'), 'access', 'plan', '--process', 'example', '--params', 'invalid.json'],
        { cwd: tmp, env, encoding: 'utf8' });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /--params/);
      assert.doesNotMatch(run.stderr, /PRIVATE_VALUE|SyntaxError/);
    }
  });
  check('the edit hook protects the connection managed in the current turn', () => {
    reset(); list('one', 'two');
    const session = 'fictional-session';
    env.QWEN_CODE_SESSION_ID = session; env.QWEN_CODE_PROMPT_ID = 'same-headless-prompt';
    const workspace = fs.realpathSync.native(tmp);
    const slug = (process.platform === 'win32' ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, '-');
    const log = 'fictional-profile/projects/' + slug + '/chats/' + session + '.jsonl';
    const message = (uuid, text) => JSON.stringify({ type: 'user', provenance: 'real_user', uuid,
      sessionId: session, message: { role: 'user', parts: [{ text }] } }) + '\n';
    write(log, message('request', 'Настрой Jira'));
    try {
      const before = [read(mine), read(project)];
      const question = call();
      assert.equal(question.nextAction, 'ask-user');
      assert.equal(question.endTurn, true);
      const { hash } = require('../../tools/lib/runtime/run-storage');
      const receipt = JSON.parse(read('.git/rockit-access-' + hash(session) + '.json'));
      assert.equal(receipt.turn.message, 'request', 'access apply must read the actual user turn from the workspace journal');
      assert.deepEqual([read(mine), read(project)], before);
      const { managedEdit } = require('../../tools/lib/config/access-edits');
      const event = { cwd: tmp, session_id: session, tool_input: { file_path: mine, content:
        JSON.stringify({ ...JSON.parse(read(mine)), mcpNames: { [alias]: 'one' } }) } };
      const priorHome = process.env.GIGACODE_HOME;
      try {
        process.env.GIGACODE_HOME = env.GIGACODE_HOME;
        const { currentTurn } = require('../../tools/lib/integrations/gigacode-turn');
        assert.equal(currentTurn(tmp, session)?.message, 'request', 'the edit hook must read the same journal');
        assert.ok(managedEdit(event));
        event.tool_input.content = read(mine);
        assert.equal(managedEdit(event), false);
      } finally {
        if (priorHome === undefined) delete process.env.GIGACODE_HOME;
        else process.env.GIGACODE_HOME = priorHome;
      }
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('the selected option is applied in a client session without a chat journal', () => {
    reset({}, [{ id: 'ops', mcpServer: 'one', displayName: 'Операции' },
      { id: 'orders', mcpServer: 'two', displayName: 'Заказы' }]);
    list('one', 'two');
    env.QWEN_CODE_SESSION_ID = 'session-without-journal';
    env.QWEN_CODE_PROMPT_ID = 'prompt';
    try {
      const question = call();
      assert.equal(question.nextAction, 'ask-user');
      const [first, selected] = question.choiceOptions;
      assert.deepEqual(selected, { server: 'two', label: 'Заказы' });
      const firstPosition = question.summary.indexOf(first.label);
      assert.ok(firstPosition >= 0 && question.summary.indexOf(selected.label) > firstPosition,
        'the question must show both labels in choiceOptions order');
      assert.equal(call('--select', selected.server).bindingWritten, selected.server);
      assert.equal(JSON.parse(read(mine)).mcpNames[alias], selected.server);
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('a configuration edit during the status check survives and prevents cleanup', () => {
    reset(); list('two');
    const before = read(mine);
    write('cli.js', "const fs=require('node:fs');const file='.gigacode/settings.json';const value=JSON.parse(fs.readFileSync(file));value.permissions={allow:['changed']};fs.writeFileSync(file,JSON.stringify(value));process.stdout.write(fs.readFileSync('mcp.txt'));");
    const run = spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
      '--service', alias, '--cli', path.join(tmp, 'cli.js')], { cwd: tmp, env, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Настройки изменились/);
    const after = JSON.parse(read(project));
    assert.deepEqual(after.permissions, { allow: ['changed'] });
    assert.deepEqual(after.mcpServers, settings.mcpServers);
    assert.equal(read(mine), before);
  });
} finally { close(); }
