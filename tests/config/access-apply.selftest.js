'use strict';

const { execFileSync } = require('node:child_process');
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
  check('a model cannot supply its own answer in the turn that requested a selection', () => {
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
      assert.equal(call('--select', 'one').nextAction, 'ask-user');
      assert.deepEqual([read(mine), read(project)], before);
      const { managedEdit } = require('../../tools/lib/config/access-edits');
      const event = { cwd: tmp, session_id: session, tool_input: { file_path: mine, content:
        JSON.stringify({ ...JSON.parse(read(mine)), mcpNames: { [alias]: 'one' } }) } };
      const priorHome = process.env.GIGACODE_HOME;
      try {
        process.env.GIGACODE_HOME = env.GIGACODE_HOME;
        const { currentTurn } = require('../../tools/lib/integrations/gigacode-turn');
        assert.equal(currentTurn(tmp, undefined, session)?.message, 'request', 'the edit hook must read the same journal');
        assert.ok(managedEdit(event));
        event.tool_input.content = read(mine);
        assert.equal(managedEdit(event), false);
      } finally {
        if (priorHome === undefined) delete process.env.GIGACODE_HOME;
        else process.env.GIGACODE_HOME = priorHome;
      }
      fs.appendFileSync(path.join(tmp, log), message('answer', 'Мне подходит второй вариант.'));
      assert.equal(call('--select', 'two').bindingWritten, 'two');
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('an expired pending question is dropped and asked again, taking stray files with it', () => {
    reset(); list('one', 'two');
    const session = 'expiring-session';
    env.QWEN_CODE_SESSION_ID = session; env.QWEN_CODE_PROMPT_ID = 'expired-prompt';
    const workspace = fs.realpathSync.native(tmp);
    const slug = (process.platform === 'win32' ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, '-');
    const log = 'fictional-profile/projects/' + slug + '/chats/' + session + '.jsonl';
    write(log, JSON.stringify({ type: 'user', provenance: 'real_user', uuid: 'request',
      sessionId: session, message: { role: 'user', parts: [{ text: 'Настрой Jira' }] } }) + '\n');
    try {
      assert.equal(call().nextAction, 'ask-user');
      const { hash } = require('../../tools/lib/runtime/run-storage');
      const gitDir = path.join(tmp, '.git');
      const own = path.join(gitDir, 'rockit-choice-' + hash(JSON.stringify([session, alias])) + '.json');
      assert.ok(fs.existsSync(own));
      const stray = path.join(gitDir, 'rockit-choice-' + 'e'.repeat(64) + '.json');
      fs.writeFileSync(stray, '{}');
      const old = new Date(Date.now() - 2 * 86_400_000);
      fs.utimesSync(own, old, old); fs.utimesSync(stray, old, old);
      assert.equal(call().nextAction, 'ask-user');
      assert.ok(!fs.existsSync(stray), 'the stray expired file must be removed');
      assert.ok(fs.existsSync(own), 'the question is asked again with a fresh file');
      assert.ok(Date.now() - fs.statSync(own).mtimeMs < 60_000);
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
 check('a configuration edit during the status check survives and prevents cleanup', () => {
    reset(); list('two');
    const before = read(mine);
    write('cli.js', "const fs=require('node:fs');const file='.gigacode/settings.json';const value=JSON.parse(fs.readFileSync(file));value.permissions={allow:['changed']};fs.writeFileSync(file,JSON.stringify(value));process.stdout.write(fs.readFileSync('mcp.txt'));");
    const run = require('node:child_process').spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
      '--service', alias, '--cli', path.join(tmp, 'cli.js')], { cwd: tmp, env, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Настройки изменились/);
    const after = JSON.parse(read(project));
    assert.deepEqual(after.permissions, { allow: ['changed'] });
    assert.deepEqual(after.mcpServers, settings.mcpServers);
    assert.equal(read(mine), before);
  });
} finally { close(); }
