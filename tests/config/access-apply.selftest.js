'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')();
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
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}
function personal(servers) { write('fictional-profile/settings.json', JSON.stringify({ mcpServers: servers })); }
// У каждого объявленного сервера свой служебный адрес, поэтому группы совпадения разные и несколько
// имён одной системы дают вопрос, а не одну группу.
const announced = (...names) => personal(Object.fromEntries(names.map(name =>
  [name, { env: { JIRA_URL: url, AUX_URL: 'https://' + name + '.invalid' } }])));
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
  check('a declared candidate binds while the client answers that nothing is lifted, and the delivery section goes at once', () => {
    reset(); announced('one');
    const result = call();
    assert.equal(result.decision, 'привязка сохранена');
    assert.equal(result.bindingWritten, 'one');
    assert.equal(result.nextAction, 'finish-setup');
    // Маршрутизация идёт по mcpNames, поэтому замещённая секция вырезается вместе с привязкой: до
    // вырезания она служила только тем, что клиент продолжал поднимать её сервер с его инструментами.
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.ok(!result.pendingCleanup, 'вернулся признак оставленной секции');
    assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
    assert.deepEqual(JSON.parse(read(project)), { permissions: settings.permissions, mcpServers: { unrelated: settings.mcpServers.unrelated } });
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'one');
    // Клиент ответил — свидетельством служит его ответ, даже если поднятого сервера в нём нет.
    assert.equal(result.evidence, 'client');
    assert.equal(result.server, null, 'сервер из настроек назван поднятым');
    assert.match(result.summary, /ещё не подтверждено/);
  });
  check('the saved client answer names the lifted server; a retry neither rebinds nor repeats cleanup', () => {
    reset(); announced('one');
    assert.deepEqual(call().removedSections, ['rk-jira'], 'привязка без снимка клиента не вырезала секцию');
    const before = [read(mine), read(project)];
    const again = call(...list('one'));
    assert.equal(again.decision, 'привязка сохранена');
    assert.equal(again.bindingWritten, null);
    // Вырезанной секции сверка не ищет: иначе повтор называл бы чистку несделанной.
    assert.deepEqual(again.removedSections, []);
    assert.ok(!again.backup);
    assert.equal(again.server, 'one');
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('every announced choice is offered and the question is the same whatever is lifted', () => {
    reset();
    const before = [read(mine), read(project)];
    const question = call();
    assert.equal(question.nextAction, 'ask-user');
    assert.equal(question.endTurn, true);
    assert.deepEqual(question.choices, ['one', 'two', 'three']);
    for (const ready of [[], ['one'], ['one', 'two', 'three']]) {
      const same = call(...list(...ready));
      assert.deepEqual(same.choices, ['one', 'two', 'three'], 'поднятые серверы изменили набор предложений');
      assert.equal(same.nextAction, 'ask-user');
    }
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'former').decision, 'выбор устарел');
    assert.equal(call('--select', 'former').nextAction, 'refresh');
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('the chosen connection is written and only its unused section is archived', () => {
    reset();
    const result = call('--select', 'two');
    assert.equal(result.bindingWritten, 'two');
    // Снимок ответа клиента для чистки больше не нужен: выбор уже записан в mcpNames.
    assert.equal(result.server, null);
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'two');
  });
  check('cleanup of an existing binding preserves the personal config byte for byte', () => {
    reset({ [alias]: 'two' });
    const before = read(mine), result = call();
    assert.equal(result.bindingWritten, null);
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.equal(read(mine), before);
  });
  check('another alias or a literal task store retains the section after binding', () => {
    for (const [names, stores] of [[{ 'jira-delta-alias': 'rk-jira' }, []], [{}, [{ id: 'desk', mcpServer: 'rk-jira' }]]]) {
      reset(names, stores);
      const before = read(project), result = call('--select', 'two');
      assert.equal(result.bindingWritten, 'two');
      assert.deepEqual(result.removedSections, []);
      assert.equal(read(project), before);
    }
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
    const moved = call('--select', 'one');
    assert.equal(moved.bindingWritten, 'one');
    assert.deepEqual(moved.removedSections, ['rk-jira']);
  });
  check('a binding the machine knows stays untouched whatever the client answers about it', () => {
    // Прежняя привязка не роняется из-за того, что сервер лежит или его состояние не видно:
    // подъём — не признак правильности имени. Секция поставки при такой привязке вырезана сразу,
    // поэтому повтору вырезанного имени не хватает.
    reset({ [alias]: 'one' });
    assert.deepEqual(call(...list()).removedSections, ['rk-jira']);
    assert.equal(call().decision, 'привязка сохранена');
    assert.deepEqual(call().removedSections, []);
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'one');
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
    // Ответ человека в этом случае — предупреждение обычным текстом, а не карточка с выбором.
    const text = execFileSync(process.execPath, [KIT, 'access', 'apply', '--service', alias, '--cli', 'client-cli.js', '--reply'],
      { cwd: tmp, env, encoding: 'utf8' });
    assert.match(text, /остаётся сервер поставки/);
    assert.deepEqual([read(mine), read(project)], before);
    announced('one');
    assert.equal(call().bindingWritten, 'one');
  });
  check('a connection the client never approved still gets its binding, marked as waiting', () => {
    // Привязка выбирает имя и не поднимает сервер, поэтому ожидание подтверждения — признак,
    // а не запрет: доступ появится в следующей сессии вместе с согласием клиента. Чистка ждать
    // подтверждения тоже не ждёт — перекрытая секция в прогонах уже не участвует.
    reset(); announced('one'); approvals({});
    const result = call();
    assert.equal(result.approval, 'no-record');
    assert.equal(result.approvalNeeded, true);
    assert.equal(result.nextAction, 'finish-setup');
    assert.equal(result.bindingWritten, 'one');
    assert.deepEqual(result.removedSections, ['rk-jira'], 'секция поставки осталась из-за ожидания подтверждения');
  });
  check('the live client answer names the lifted server while the saved snapshot stays an override', () => {
    reset(); announced('one');
    assert.equal(call().server, null, 'поднятым назван сервер без ответа клиента');
    lift('one');
    assert.equal(call().server, 'one', 'живой ответ клиента не называет поднятое подключение');
    assert.equal(call(...list('one')).server, 'one', 'снимок клиента перестал перебивать живой ответ');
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
  // Привязка выполняется асинхронно, поэтому её исход собирается заранее, а проверка остаётся
  // синхронной: иначе набор закончился бы раньше проверок.
  reset(); announced('one');
  const raced = await racingEdit();
  check('a configuration edit during the comparison survives and prevents cleanup', () => {
    assert.match(raced.error, /Настройки изменились во время сверки/);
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
    await apply(tmp, { service: alias, cli: 'client-cli.js' }, inspect);
    return { error: '', before, saved };
  } catch (error) {
    return { error: error.message, before, saved };
  } finally {
    if (priorApprovals === undefined) delete process.env.QWEN_CODE_MCP_APPROVALS_PATH;
    else process.env.QWEN_CODE_MCP_APPROVALS_PATH = priorApprovals;
    if (priorHome === undefined) delete process.env.GIGACODE_HOME;
    else process.env.GIGACODE_HOME = priorHome;
  }
}
