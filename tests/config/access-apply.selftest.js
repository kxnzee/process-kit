'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp: folder, fs, path, write, assert, check, close, source } = require('../fixture')();
const tmp = fs.realpathSync.native(folder);
const { projectKey } = require('../../tools/lib/integrations/client-servers');
const { apply } = require('../../tools/lib/config/access-apply');
const { survey } = require('../../tools/lib/config/access');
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
// Имена и адреса личных серверов лежат в файле настроек клиента, подтверждения запуска — в файле
// клиента по пути копии. Прогон подсовывает оба той же парой переменных, что и клиент: иначе
// привязка зависела бы от того, какие серверы заведены у разработчика.
const env = { ...process.env, GIGACODE_HOME: path.join(tmp, 'fictional-profile'),
  QWEN_CODE_MCP_APPROVALS_PATH: path.join(tmp, 'approvals.json') };
delete env.QWEN_CODE_SESSION_ID;
delete env.QWEN_CODE_PROMPT_ID;
const KIT = path.join(source, 'tools/kit.js');
function call(...extra) {
  // Привязка спрашивает подъём у клиента живым вызовом, поэтому прогон даёт ей подставной интерфейс:
  // иначе исход зависел бы от того, какие серверы подняты у разработчика.
  const cli = extra.includes('--cli') ? [] : ['--cli', 'client-cli.js'];
  const run = spawnSync(process.execPath, [KIT, 'access', 'apply', '--service', alias, ...cli, ...extra],
    { cwd: tmp, env, encoding: 'utf8' });
  const result = JSON.parse(run.stdout);
  assert.equal(run.status, result.ok === false ? 1 : 0, run.stdout + run.stderr);
  return result;
}
function personal(servers) { write('fictional-profile/settings.json', JSON.stringify({ mcpServers: servers })); }
// Один адрес не объединяет разные учётные записи.
const announced = (...names) => personal(Object.fromEntries(names.map(name => [name, { httpUrl: url }])));
function approvals(records) {
  write('approvals.json', JSON.stringify({ [projectKey(tmp)]: Object.fromEntries(
    Object.entries(records || {}).map(([name, status]) => [name, { hash: 'fixture', status }])) }, null, 2));
}
// Подставной интерфейс клиента печатает заготовку прогона: живое поднятие серверов нельзя вывести из
// настроек, и прогон не должен зависеть от того, что поднято у разработчика.
const STUB = 'const fs=require("node:fs");const key=process.argv.includes("list-secrets")?"client-keys.txt":"client-lift.txt";' +
  'process.stdout.write(fs.existsSync(key)?fs.readFileSync(key,"utf8"):"");';
function lift(...ready) {
  write('client-lift.txt', ['rk-jira', 'one', 'two', 'three'].map(name =>
    ready.includes(name) ? '✓ ' + name + ': Connected' : '✗ ' + name + ': Disconnected').join('\n'));
}
function reset(names = {}, stores = []) {
  write(project, JSON.stringify(settings));
  write(mine, JSON.stringify({ ...profile, mcpNames: names, taskStores: stores }));
  write('client-cli.js', STUB);
  lift();
  announced('one', 'two', 'three');
  approvals({ 'rk-jira': 'approved' });
}
// Сохранённый снимок ответа клиента перебивает живой вызов — тот же обходной путь, что в контуре,
// где интерфейс поднимать нельзя.
function list(...ready) {
  write('mcp.txt', ['rk-jira', 'one', 'two', 'three'].map(name =>
    ready.includes(name) ? '✓ ' + name + ': Connected' : '✗ ' + name + ': Disconnected').join('\n'));
  return '--list mcp.txt'.split(' ');
}
(async () => {
try {
  execFileSync('git', ['init', '-q', '-b', 'my'], { cwd: tmp });
  check('a working default stays selected even if the personal server is ready', () => {
    for (const ready of [[], ['one']]) {
      reset(); announced('one'); lift('rk-jira', ...ready); approvals({});
      const before = [read(mine), read(project)], result = call();
      assert.equal(result.server, 'rk-jira');
      assert.equal(result.approvalNeeded, false);
      assert.equal(result.nextAction, 'finish-setup');
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('a failed replacement or a saved list cannot displace the project server', () => {
    reset(); announced('one');
    const before = [read(mine), read(project)];
    for (const result of [call(), call(...list('one'))]) {
      assert.equal(result.server, null);
      assert.deepEqual(result.removedSections, []);
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('a pending personal name or a placeholder script cannot redirect the service', () => {
    reset(); announced('one');
    const before = [read(mine), read(project)];
    write('client-lift.txt', '● one: Pending approval');
    assert.equal(call().nextAction, 'check-client');
    personal({ one: { command: 'node', args: ['TODO: script'], env: { JIRA_URL: url } } });
    write('client-lift.txt', '● rk-jira: Pending approval');
    assert.equal(call().bindingWritten, null);
    for (const name of ['TODO_jira', 'jira-TODO', 'jira_TODO']) {
      announced(name);
      write('client-lift.txt', '✓ ' + name + ': Connected');
      assert.equal(call().bindingWritten, null);
    }
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('a rejected project candidate is not selected even when connected', () => {
    reset(); personal({}); lift('one');
    write(project, JSON.stringify({ mcpServers: { ...settings.mcpServers, one: { httpUrl: url } } }));
    approvals({ one: 'rejected', 'rk-jira': 'approved' });
    const before = [read(mine), read(project)], result = call();
    assert.equal(result.bindingWritten, null);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('refusing the default still permits an explicit choice of a different account', () => {
    reset(); announced('one', 'two'); approvals({ 'rk-jira': 'rejected' }); lift('one');
    const before = [read(mine), read(project)], question = call();
    assert.equal(question.nextAction, 'ask-user');
    assert.deepEqual(question.choices, ['one', 'two']);
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'one').bindingWritten, 'one');
  });
  check('every announced choice is offered and the question is the same whatever is lifted', () => {
    reset(); lift('one');
    const before = [read(mine), read(project)];
    const question = call();
    assert.equal(question.nextAction, 'ask-user');
    assert.equal(question.endTurn, true);
    assert.equal(new Set(question.choiceOptions.map(row => row.label)).size, 3);
    assert.deepEqual(question.choices, ['one', 'two', 'three']);
    for (const ready of [[], ['one'], ['one', 'two', 'three']]) {
      const same = call(...list(...ready));
      assert.deepEqual(same.choices, ['one', 'two', 'three'], 'поднятые серверы изменили набор предложений');
      assert.equal(same.nextAction, 'ask-user');
    }
    assert.deepEqual([read(mine), read(project)], before);
    approvals({});
    assert.equal(call(...list('rk-jira', 'one')).nextAction, 'ask-user');
    announced('one');
    const stale = call('--select', 'two');
    assert.equal(stale.nextAction, 'refresh');
    assert.deepEqual(stale.choices, ['one']);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('the chosen connection is written and only its unused section is archived', () => {
    reset(); lift('two');
    const result = call('--select', 'two');
    assert.equal(result.bindingWritten, 'two');
    assert.equal(result.server, 'two');
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
    assert.deepEqual(JSON.parse(read(project)), { permissions: settings.permissions, mcpServers: { unrelated: settings.mcpServers.unrelated } });
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'two');
  });
  check('cleanup of an existing binding preserves the personal config byte for byte', () => {
    reset({ [alias]: 'two' }); lift('two');
    const before = read(mine), result = call();
    assert.equal(result.bindingWritten, null);
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.equal(read(mine), before);
  });
  check('another alias or a literal task store retains the section after binding', () => {
    for (const [names, stores] of [[{ 'jira-delta-alias': 'rk-jira' }, []], [{}, [{ id: 'desk', mcpServer: 'rk-jira' }]]]) {
      reset(names, stores); lift('two');
      const before = read(project), result = call('--select', 'two');
      assert.equal(result.bindingWritten, 'two');
      assert.deepEqual(result.removedSections, []);
      assert.equal(read(project), before);
    }
  });
  check('a project name in action defaults protects the section during cleanup', () => {
    const file = 'actions/run-query/ACTION.md', original = read(file);
    reset(); lift('two');
    const before = read(project);
    try {
      write(file, original.replace('consumes:', 'defaults:\n  taskStoreMcpServer: rk-jira\nconsumes:'));
      const result = call('--select', 'two');
      assert.equal(result.bindingWritten, 'two');
      assert.deepEqual(result.removedSections, []);
      assert.equal(read(project), before);
    } finally { write(file, original); }
  });
  // Прежняя привязка ведёт на имя, которого машина не знает, а совпадение есть: это предложение
  // заменить привязку, а не отказ «подключение недоступно».
  check('a binding the machine no longer knows is replaced only after the answer', () => {
    reset({ [alias]: 'former' }); announced('one');
    const before = [read(mine), read(project)], result = call(...list('one'));
    assert.equal(result.decision, 'перепривязка: подтвердить замену');
    assert.equal(result.nextAction, 'ask-user');
    assert.deepEqual(result.choices, ['one']);
    assert.deepEqual([read(mine), read(project)], before);
    lift('one');
    const moved = call('--select', 'one');
    assert.equal(moved.bindingWritten, 'one');
    assert.deepEqual(moved.removedSections, ['rk-jira']);
  });
  check('returning to a pending project server requires a choice before approval', () => {
    reset({ [alias]: 'former' }); personal({});
    write('client-lift.txt', '● rk-jira: Pending approval');
    const before = [read(mine), read(project)];
    assert.equal(call().nextAction, 'ask-user');
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'rk-jira').nextAction, 'request-approval');
  });
  check('a known binding is kept on failure and switching to the project overrides the team choice', () => {
    reset({ [alias]: 'one' }); announced('one');
    assert.deepEqual(call(...list()).removedSections, []);
    assert.equal(call().decision, 'привязка сохранена');
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'one');
    write('config/team/config.json', JSON.stringify({ schemaVersion: 2, team: { id: 'ops', name: 'Ops', owners: [] },
      mcpNames: { [alias]: 'other' } }));
    write(mine, JSON.stringify({ ...JSON.parse(read(mine)), teamId: 'ops' }));
    lift('rk-jira');
    const before = [read(mine), read(project)];
    assert.equal(call().nextAction, 'ask-user');
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'rk-jira').server, 'rk-jira');
    assert.equal(call().configuredServer, 'rk-jira');
  });
  check('a connection nobody declared stays unavailable and keeps the settings untouched', () => {
    reset({ [alias]: 'former' }); personal({});
    const before = [read(mine), read(project)], result = call();
    assert.equal(result.nextAction, 'unavailable');
    assert.equal(result.endTurn, true);
    assert.equal(result.server, null);
    assert.deepEqual(result.choices, []);
    assert.equal(result.diagnostic.server, 'former');
    assert.match(result.summary, /не объявлено ни в настройках этой копии/);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('unreadable client settings leave the comparison to the live answer and write nothing', () => {
    reset();
    write('fictional-profile/settings.json', '{ тут не JSON');
    const before = [read(mine), read(project)];
    const result = call();
    // Ответ клиента называет имена и точки доступа, поэтому сопоставление идёт по нему; ограничение
    // сверки настроек профиля остаётся открыто помеченным в clientNote у самой сверки.
    assert.equal(result.decision, 'нет дубля');
    assert.equal(result.evidence, 'client');
    assert.equal(result.server, null);
    assert.equal(result.bindingWritten, null);
    assert.deepEqual(result.removedSections, []);
    assert.deepEqual([read(mine), read(project)], before, 'несверенные настройки что-то изменили');
    write('client-lift.txt', '● rk-jira: Pending approval\n✓ one: Connected');
    assert.equal(call().reason, 'unknown-profile');
    announced('one'); lift('one');
    assert.equal(call().bindingWritten, 'one');
  });
  check('an unreadable profile blocks cleanup of an existing binding, a refusal still allows an explicit return', () => {
    reset({ [alias]: 'one' }); lift('one');
    write(project, JSON.stringify({ mcpServers: { ...settings.mcpServers, one: { httpUrl: url } } }));
    write('fictional-profile/settings.json', '{');
    const before = [read(mine), read(project)];
    assert.equal(call().reason, 'unknown-profile');
    personal({}); approvals({ one: 'rejected' }); lift('one', 'rk-jira');
    const question = call();
    assert.equal(question.nextAction, 'ask-user');
    assert.deepEqual(question.choices, ['rk-jira']);
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'rk-jira').server, 'rk-jira');
  });
  check('only the effective server determines whether approval is needed', () => {
    reset(); announced('one'); approvals({});
    write('client-lift.txt', '● rk-jira: Pending approval');
    const result = call();
    assert.equal(result.approval, 'not-gated');
    assert.equal(result.approvalNeeded, false);
    assert.equal(result.bindingWritten, 'one');
    assert.deepEqual(result.removedSections, []);
    for (const retry of [call(), call('--select', 'one')]) {
      assert.equal(retry.nextAction, 'finish-setup');
      assert.equal(retry.bindingWritten, null);
      assert.equal(retry.approvalNeeded, false);
    }
    lift('one');
    assert.deepEqual(call().removedSections, ['rk-jira']);
    assert.equal(call(...list('one')).server, null);
  });
  check('an interrupted cleanup reports the saved binding and resumes without rewriting it', () => {
    reset(); announced('one'); lift('one');
    const state = path.join(tmp, '.gigacode/state');
    fs.mkdirSync(state, { recursive: true });
    fs.renameSync(state, state + '-saved');
    try {
      write('.gigacode/state', 'blocked');
      const result = call('--reply');
      assert.equal(result.nextAction, 'check-setup');
      assert.equal(result.bindingWritten, 'one');
      assert.equal(result.bindingFile, mine);
      assert.deepEqual(result.removedSections, []);
      assert.ok(JSON.parse(read(project)).mcpServers['rk-jira']);
    } finally { fs.unlinkSync(state); fs.renameSync(state + '-saved', state); }
    const before = read(mine), retry = call();
    assert.equal(retry.bindingWritten, null);
    assert.equal(read(mine), before);
    assert.deepEqual(retry.removedSections, ['rk-jira']);
    assert.deepEqual(call().removedSections, []);
  });
  check('an unusable client interface stops the binding and names its own reason', () => {
    reset();
    const before = [read(mine), read(project)];
    const result = call('--cli', 'fictional-cli.js');
    assert.equal(result.nextAction, 'check-client');
    assert.equal(result.listReason, 'entry-missing');
    assert.match(result.summary, /переданный вход интерфейса не найден/);
    assert.deepEqual([read(mine), read(project)], before, 'отказ интерфейса что-то изменил в настройках');
  });
  check('the launcher declared by the client itself is preferred over a name from PATH', () => {
    // Подъём привязка берёт только из ответа интерфейса, поэтому прогон показывает, чей ответ принят:
    // поднятым оказывается имя из заготовки, которого у настоящего клиента машины нет.
    reset(); announced('one'); lift('one');
    const clientEnv = { ...env, QWEN_CODE_CLI: path.join(tmp, 'client-cli.js') };
    delete clientEnv.GIGACODE_CLI;
    const run = spawnSync(process.execPath, [KIT, 'access', 'apply', '--service', alias],
      { cwd: tmp, env: clientEnv, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.bindingWritten, 'one');
    assert.equal(result.server, 'one', 'подъём взят не у объявленного клиентом интерфейса');
  });
  check('the edit hook protects the connection managed in the current turn', () => {
    reset();
    const session = 'fictional-session';
    env.QWEN_CODE_SESSION_ID = session; env.QWEN_CODE_PROMPT_ID = 'same-headless-prompt';
    const slug = (process.platform === 'win32' ? tmp.toLowerCase() : tmp).replace(/[^a-zA-Z0-9]/g, '-');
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
    lift('two');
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
      const applied = call('--select', selected.server);
      assert.equal(applied.bindingWritten, selected.server);
      assert.ok(applied.summary.includes(selected.label));
      assert.equal(JSON.parse(read(mine)).mcpNames[alias], selected.server);
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  // Привязка выполняется асинхронно, поэтому её исход собирается заранее, а проверка остаётся
  // синхронной: иначе набор закончился бы раньше проверок.
  reset(); announced('one'); lift('one');
  const raced = await racingEdit();
  check('a configuration edit during the comparison survives and prevents cleanup', () => {
    assert.equal(raced.error, 'settings-changed');
    const after = JSON.parse(read(project));
    assert.deepEqual(after.permissions, { allow: ['changed'] }, 'чужая правка настроек перезаписана сверкой');
    assert.deepEqual(after.mcpServers, JSON.parse(raced.saved).mcpServers);
    assert.equal(read(mine), raced.before);
  });
} finally { close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

// Человек правит настройки, пока сверка занята: её результат устарел и не должен ни где-то что-то
// менять, ни перетирать чужую правку. Правка вносится в момент, когда сверка читает состав копии.
async function racingEdit() {
  const before = read(mine), saved = read(project);
  let inspected = 0;
  const inspect = (cwd, options) => {
    const report = survey(cwd, options);
    if (++inspected === 1) write(project, JSON.stringify({ ...settings, permissions: { allow: ['changed'] } }));
    return report;
  };
  const priorApprovals = process.env.QWEN_CODE_MCP_APPROVALS_PATH;
  process.env.QWEN_CODE_MCP_APPROVALS_PATH = env.QWEN_CODE_MCP_APPROVALS_PATH;
  const priorHome = process.env.GIGACODE_HOME;
  process.env.GIGACODE_HOME = env.GIGACODE_HOME;
  try {
    const result = await apply(tmp, { service: alias, cli: 'client-cli.js' }, inspect);
    return { error: result.reason, before, saved };
  } finally {
    if (priorApprovals === undefined) delete process.env.QWEN_CODE_MCP_APPROVALS_PATH;
    else process.env.QWEN_CODE_MCP_APPROVALS_PATH = priorApprovals;
    if (priorHome === undefined) delete process.env.GIGACODE_HOME;
    else process.env.GIGACODE_HOME = priorHome;
  }
}
