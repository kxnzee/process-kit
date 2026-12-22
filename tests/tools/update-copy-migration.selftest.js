'use strict';
// Миграционная проверка обновления личной копии: свой сценарий создаётся и допускается штатно,
// затем копия последовательно обновляется до выпусков, меняющих структуру конфигурации, общий
// сценарий, общее действие своего сценария, общие скиллы и описание подключения.
// Диалог, который ведёт скилл rk-update, печатается и сохраняется файлом.
const ctx = require('../fixture')({ prefix: 'pk update copy migration ' });
const { fs, path, assert, check, tmp } = ctx;
const { spawnSync, execFileSync } = require('node:child_process');
const { updatePlan, STEPS, STEP_TITLES, RESTORE_NOW_TITLE, PHASES, gitRunner } = require('../../tools/lib/git/update-plan');
const { SETTINGS_FILE } = require('../../tools/lib/config/gigacode-settings');
const { releaseState } = require('../../tools/lib/git/release-state');
const seedPublication = require('../fixture').seedPublication;

const profile = { name: 'Проверка Миграции', email: 'probe@example.invalid' };
const OWN = 'my-update-probe';
const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
// Заглушка плана подменяет отдельные команды, а остальные обязана отдавать ровно то, что видит
// производственный бегунок (`release-tags.js`): он не обрезает вывод. Обрезка съедает лидирующий
// пробел статуса в `status --porcelain -z`, и разбор теряет первую точку пути — правка конфигурации
// переставала попадать в свой исход, оставаясь «прочим файлом». Отказ команды передаётся как null.
const rawGit = gitRunner(tmp);
const kit = (args, input) => { const r = spawnSync(process.execPath, [path.join(tmp, 'tools/kit.js'), ...args], { cwd: tmp, encoding: 'utf8', input }); return { out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status }; };
const put = (file, text) => { const full = path.join(tmp, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
const read = file => fs.readFileSync(path.join(tmp, file), 'utf8');
const commit = message => { git('add', '--', '.'); git('commit', '-q', '--no-verify', '-m', message); };
// Выпуск общего уровня: правка ложится на master, метка уходит в refs/remotes/origin/master, копия остаётся на своей ветке.
function release(tag, message, apply) {
  git('switch', '-q', 'master');
  apply();
  commit(message);
  if (tag) git('tag', tag);
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  git('switch', '-q', 'my');
}
const recheckOf = (plan, name) => plan.recheckAfterUpdate.find(item => item.process === name) || null;
const labels = plan => plan.entities.map(item => item.label);
const steps = plan => plan.install.map(item => item.step);
// Форма ответа плана не зависит от исхода: набор ключей состава сверяется сравнением живых планов,
// а не списком групп — новая группа в плане не требует правки проверки.
const changesKeys = plan => Object.keys(plan.changes).sort();
const emptyChanges = changes => Object.entries(changes)
  .every(([key, value]) => key === 'settings' ? value.changed === false
    : Array.isArray(value) ? value.length === 0 : value === false);
// Эталон формы — состав плана с предложением из сценария 13; сценарии идут по порядку.
let offeredChanges = null;

// Реплики человека соответствуют правилу речи: уровни и результат, без git-терминов.
const dialogue = [];
const agent = text => dialogue.push({ who: 'Агент', text });
const human = text => dialogue.push({ who: 'Человек', text });
// Сверяют по стабильному идентификатору `step`, а в диалог идёт человеческая формулировка.
const HUMAN_STEPS = {
  [STEPS.accesses]: 'завести значения доступов в хранилище клиента',
  [STEPS.restart]: 'перезапустить сессию, чтобы клиент показал новые скиллы и подтверждённые серверы',
  [STEPS.runs]: 'завершить открытые прогоны до обновления',
  [STEPS.save]: 'сохранить свои правки — пока они несохранены, слияние невозможно',
};
// Обязан ли шаг предшествовать слиянию, говорит план (`phase`), а не позиция в массиве и не список,
// заведённый в тесте: иначе порядок шагов можно изменить так, что проверка этого не заметит.
const beforeMerge = step => step.phase === PHASES.beforeMerge;
// Что из шагов установки агент выполняет сам; распаковку поставки согласования не спрашивают.
const AGENT_ASKS = {
  [STEPS.config]: 'сверить настройки копии',
  [STEPS.protection]: 'заново установить защиту коммита и отправки',
  [STEPS.unpack]: 'заново распаковать архив серверов доступа и проверить запуск',
  [STEPS.hideSettings]: 'спрятать блоки клиента на время слияния',
  [STEPS.restoreSettings]: 'вернуть блоки клиента после слияния и сверить их содержимым',
};
// Состав читают по сущностям копии: имя и что с ней стало. Формулировки готовы в плане (`entities`).
function tellEntities(plan) {
  for (const item of plan.entities.slice(0, 5)) agent(`${item.label}.`);
  if (plan.entities.length > 5) agent(`Ещё затронуто ${plan.entities.length - 5} сущностей — назову по запросу.`);
  if (plan.unlistedFiles) agent('Ещё в выпуске правки платформы, документации и проверок: сущности копии они не меняют.');
}
function tellPlan(plan) {
  // Предложения нет — об обновлении молчим, сколько бы своих сохранений поверх текущего выпуска ни лежало.
  if (!plan.updateOffered) return;
  agent(`Вы работаете с версией ${plan.from.tag}, предлагаю обновить до ${plan.to.tag}.`);
  // Разные новые выпуски на двух уровнях — выбор человека, а не техничный выбор агента.
  if (plan.askSource) agent(`Новый выпуск есть на двух уровнях: ${plan.offers.filter(item => item.newerThanCopy).map(item => `${item.level === 'shared' ? 'общий уровень' : 'командный уровень'} — ${item.tag}`).join(', ')}. С какого уровня обновляться?`);
  if (plan.route.kind === 'shared-to-team-and-personal') agent('Этот выпуск сначала нужно перенести в командный уровень: он меняет общую для команды ветку, поэтому нужно твоё согласие.');
  // Обновление с одного уровня не приносит сохранения с другого — блок обязателен, а не по вкусу.
  if (plan.teamUnreleased) agent(`${plan.teamUnreleased.label}. ${plan.teamUnreleased.note}`);
  // Зеркальный блок: обновление с командного выпуска не приносит общий.
  if (plan.sharedUnreleased) agent(`${plan.sharedUnreleased.label}. ${plan.sharedUnreleased.note}`);
  tellEntities(plan);
  // Обязательный блок: правки вне снимка допуска называют и тогда, когда круг перепроверки пуст.
  for (const item of plan.outsideSnapshot) agent(`${item.label}: ${item.filesLabel} — ${item.note}.`);
  const names = items => items.map(item => item.process).join(', ');
  const mine = plan.recheckAfterUpdate.filter(item => item.owner === 'personal');
  const shared = plan.recheckAfterUpdate.filter(item => item.owner !== 'personal');
  if (mine.length) agent(`После обновления нужно перепроверить твои сценарии: ${names(mine)}.`);
  if (shared.length) agent(`После обновления перестанут быть проверенными общие сценарии: ${names(shared)} — их проверяет заново тот, кто их ведёт.`);
  if (plan.alreadyUnverified.length) agent(`Не опубликованы уже сейчас: ${names(plan.alreadyUnverified)}. Нужен живой прогон и новая публикация.`);
  if (plan.adapterRisks.length) agent(`Задеты описания подключений: ${plan.adapterRisks.map(risk => `${risk.process} через ${risk.action}`).join('; ')}. Публикация этого не видит, поэтому нужен живой прогон.`);
  // Неразрешённая привязка — не «рисков нет»: план не назвал систему, и риск остаётся.
  if (plan.adapterUnresolved.length) agent(`Не смог назвать подключение для: ${plan.adapterUnresolved.map(item => `${item.process} через ${item.action}`).join('; ')}. Это тоже закрывается живым прогоном.`);
  const wait = [...new Set(plan.install.filter(step => step.actor === 'human' && beforeMerge(step)).map(step => HUMAN_STEPS[step.step]))];
  if (wait.length) agent(`До обновления от тебя нужно: ${wait.join('; ')}.`);
  // Пока правки не сохранены, слияния не предлагаем: их не видно предпроверке и нечем вернуть.
  if (!plan.mergeOffered) return;
  agent('Обновить копию до этой версии?');
}
function agree(plan) {
  human('Обнови копию до этой версии.');
  git('merge', '-q', '--no-edit', '--no-verify', `refs/tags/${plan.to.tag}`);
}
// Слияние выпуска, где за копией остаётся решённая размолвка: спорные файлы берутся из выпуска.
// Сценарии 11, 13 и 13б оставляют на линии копии правку, которую план отдаёт выпуску или человеку.
// Если её не снять перед следующим слиянием, та же размолвка вспыхнет там, где её уже не проверяют, —
// и упадёт не ассерт, а сама команда слияния фикстуры.
function takeRelease(ref) {
  try { git('merge', '-q', '--no-edit', '--no-verify', ref); return; } catch { /* дальше — по списку размолвок */ }
  const conflicted = git('diff', '--name-only', '--diff-filter=U').trim().split('\n').filter(Boolean);
  assert.ok(conflicted.length, `слияние ${ref} не выполнилось — и не из-за размолвки`);
  // Конфиг подключений здесь не разбирается: `--theirs` выбросил бы блоки клиента, ради сохранения
  // которых файл и прячут. Такие размолвки решаются отдельно (пункт 14 методики).
  assert.ok(!conflicted.includes(SETTINGS_FILE), 'размолвку конфигурационного файла подключений `--theirs` не решает');
  for (const file of conflicted) { git('checkout', '--theirs', '--', file); git('add', '--', file); }
  git('commit', '-q', '--no-verify', '--no-edit');
}
// Кто что делает после обновления: посильное агент берёт на себя, остальное просит прямо. План берётся
// тот, что согласовывали до слияния, — в плане после слияния шагов установки уже нет.
function tellResult(before) {
  const state = releaseState(tmp);
  agent(`Готово: вы работаете с версией ${state.current}.`);
  // Шаги агента выполняет агент; состояние копии сверяется последним шагом — уже после слияния.
  for (const item of before.install.filter(step => step.actor === 'agent' && step.step !== STEPS.ready)) {
    if (item.step === STEPS.protection) kit(['hooks-install']);
  }
  const after = updatePlan(tmp);
  const ready = JSON.parse(kit(['setup-status']).out);
  const findings = (ready.issues || []).map(issue => typeof issue === 'string' ? issue : JSON.stringify(issue));
  agent(findings.length ? `Проверил готовность копии после обновления, нужны твои действия: ${findings.join('; ')}.` : 'Проверил готовность копии после обновления: новых замечаний нет.');
  const mineAfter = [...new Set(after.alreadyUnverified.filter(item => item.owner === 'personal').map(item => item.process))];
  const myHands = [];
  if (mineAfter.length) myHands.push(`проверить ${mineAfter.join(', ')} живым прогоном и опубликовать заново, затем снова сверить готовность`);
  for (const item of before.install) if (item.actor === 'agent' && AGENT_ASKS[item.step]) myHands.push(AGENT_ASKS[item.step]);
  if (myHands.length) agent(`Это сделаю сам, скажи «делай»: ${myHands.join('; ')}.`);
  if (before.install.some(step => step.actor === 'consent')) agent('Подтверждения серверов доступа: сначала покажу весь список серверов, подтверждение выполню по твоему согласию.');
  const onlyYou = [...new Set(before.install.filter(step => step.actor === 'human').map(step => HUMAN_STEPS[step.step] || step.step))];
  if (onlyYou.length) agent(`Тут я бессилен, нужно тебе: ${onlyYou.join('; ')}. Скажи, и объясню по шагам.`);
}

try {
  check('личная копия готова, свой сценарий создан и опубликован штатно', () => {
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', profile.name); git('config', 'user.email', profile.email); git('config', 'core.autocrlf', 'false');
    put('.gitignore', '/outputs/\n');
    commit('Pull request #110: Поставка: базовый выпуск');
    git('tag', 'v2.1.0');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('switch', '-q', '-c', 'my');
    git('config', 'branch.my.pushRemote', 'no_push');
    assert.ok(/защита|Защита/.test(kit(['hooks-install']).out), 'локальная защита Git установлена');
    put('config/my/config.json', JSON.stringify({ schemaVersion: 2, profile, teamId: null, storage: { mode: 'local' }, taskStores: [], codeStores: [], preferences: {} }, null, 2) + '\n');
    const setup = JSON.parse(kit(['setup-status']).out);
    assert.equal(setup.personalReady, true, JSON.stringify(setup.issues));
    // Каркас создаётся той же командой, что и у человека: имя обязано соответствовать личному уровню.
    const scaffold = kit(['definition', 'scaffold', '--stdin'], JSON.stringify({ process: OWN }));
    assert.equal(scaffold.status, 0, scaffold.err);
    assert.ok(read(`processes/${OWN}/PROCESS.md`).includes(`name: ${OWN}`));
    // Свой сценарий явно опирается ещё и на общее действие с описанием подключения.
    put(`processes/${OWN}/PROCESS.md`, read(`processes/${OWN}/PROCESS.md`).replace('actions: [edit-text, prepare-mail-draft]', 'actions: [edit-text, prepare-mail-draft, create-meeting]'));
    // Правка обязана быть заметной: если поставка изменит формулировку `requires`, следующий
    // `check --process OWN` прошёл бы на базовых действиях и сценарий тихо выключился бы.
    assert.ok(read(`processes/${OWN}/PROCESS.md`).includes('actions: [edit-text, prepare-mail-draft, create-meeting]'), 'свой сценарий действительно опирается на общее действие create-meeting');
    const ready = JSON.parse(kit(['check', '--process', OWN, '--json']).out);
    assert.deepEqual(ready.issues, [], 'свой сценарий проходит проверку структуры');
    seedPublication(tmp, OWN, {});
    commit(`Личная копия: свой сценарий ${OWN} на общих действиях`);
    const receipt = JSON.parse(read(`processes/${OWN}/publication.json`));
    assert.equal(receipt.status, 'published');
    assert.ok(Object.keys(receipt.files).includes('actions/edit-text/ACTION.md'), 'допуск зафиксировал общее действие');
    const before = updatePlan(tmp);
    assert.equal(before.from.tag, 'v2.1.0');
    assert.equal(before.to.tag, 'v2.1.0');
    assert.equal(before.branch, 'my', 'план относится к личной ветке копии');
    assert.equal(before.own.dirty, false, 'после сохранения личного слоя дерево чистое');
    assert.equal(releaseState(tmp).newer, false, 'нового выпуска пока нет');
    // Метки новее текущей нет — об обновлении не говорим ни слова, даже когда поверх неё есть свои сохранения.
    tellPlan(before);
    assert.equal(dialogue.length, 0, 'пока метки новее нет, реплик об обновлении нет');
  });

  check('бегунок git различает пустой вывод и невыполнившуюся команду', () => {
    const run = gitRunner(tmp);
    assert.equal(run('status', '--porcelain'), '', 'чистое дерево отдаёт пустой вывод, а не отказ');
    assert.equal(run('rev-parse', '--verify', 'refs/heads/refs-do-not-exist'), null, 'команда, которую не удалось выполнить, отдаёт null');
    assert.equal(run('merge-base', '--is-ancestor', 'refs/heads/refs-do-not-exist', 'HEAD'), null, 'неизвестный коммит не доказывает расхождение истории');
    assert.equal(fs.existsSync(path.join(tmp, '.git', 'index.lock')), false, 'планирование не оставляет служебной блокировки индекса');
  });

  check('сценарий 1: изменена структура конфигурации', () => {
    release('v2.1.1', 'Pull request #111: Настройки общей копии: новый алиас подключения и значение доступа в примере', () => {
      // Общая часть проходит контракт настроек: новый алиас сервера доступа живёт в разрешённом разделе.
      const master = JSON.parse(read('config/master/config.json'));
      master.mcpServersAlias['preview-sigma-alias'] = { displayName: 'Проверочный контур', description: 'Проверка миграции: алиас добавлен выпуском.', defaultServer: 'rk-jira' };
      put('config/master/config.json', JSON.stringify(master, null, 2) + '\n');
      // Пример личных настроек контракт не проходит: там выпуск объявляет новое имя значения доступа.
      const example = JSON.parse(read('config/my/EXAMPLE.json'));
      example.reporting = { store: 'ift', token: '$secret:preview-store/token' };
      put('config/my/EXAMPLE.json', JSON.stringify(example, null, 2) + '\n');
      const settings = JSON.parse(read('.gigacode/settings.json'));
      put('.gigacode/settings.json', JSON.stringify({ ...settings, mcpServers: { ...(settings.mcpServers || {}), calendar: { command: 'node', args: ['calendar-server.js'] } } }, null, 2) + '\n');
      // Пример настроек командного уровня имеет своё имя.
      const team = JSON.parse(read('config/team/EXAMPLE.json'));
      team.preview = { enabled: true };
      put('config/team/EXAMPLE.json', JSON.stringify(team, null, 2) + '\n');
      // Новый файл настроек общего уровня имени в списке не имеет: называется своим уровнем, без пути.
      put('config/master/preview.json', JSON.stringify({ schemaVersion: 1, note: 'Проверка миграции' }, null, 2) + '\n');
    });
    const comparisons = [];
    const plan = updatePlan(tmp, null, (...args) => {
      if (args[1] === '--is-ancestor') comparisons.push(args.slice(2).join(' '));
      return rawGit(...args);
    });
    assert.deepEqual({ from: plan.from.tag, to: plan.to.tag }, { from: 'v2.1.0', to: 'v2.1.1' });
    assert.equal(comparisons.filter(pair => pair === `${plan.from.commit} ${plan.to.commit}`).length, 1, 'выбранное предложение проверяется один раз');
    // Имитируем отказ только выбранной команды в копии с известным обновлением.
    const without = command => (...args) => args[0] === command ? null : rawGit(...args);
    assert.throws(() => updatePlan(tmp, null, without('diff')), /список изменённых файлов/, 'при отказе diff нельзя предлагать слияние');
    assert.throws(() => updatePlan(tmp, null, without('ls-tree')), /дерево коммита/);
    assert.throws(() => updatePlan(tmp, null, (...args) =>
      args[0] === 'merge-base' && args[1] !== '--is-ancestor' ? null : rawGit(...args)), /общего предка/);
    const unknown = releaseState(tmp, without('merge-base'));
    assert.deepEqual([unknown.current, unknown.available, unknown.newer, unknown.behind], ['v2.1.0', 'v2.1.1', null, null]);
    assert.match(unknown.note, /Не удалось сравнить историю/);
    assert.throws(() => updatePlan(tmp, null, without('merge-base')), /порядок выпусков/);
    const uncounted = releaseState(tmp, without('rev-list'));
    assert.equal(uncounted.newer, true, 'выпуск новее даже при неизвестном числе коммитов');
    assert.equal(uncounted.behind, null);
    assert.equal(plan.route.kind, 'shared-to-personal');
    const master = plan.configChanges.find(item => item.file === 'config/master/config.json');
    assert.ok(master, 'правка структуры общих настроек найдена');
    assert.ok(master.added.includes('mcpServersAlias.preview-sigma-alias.defaultServer'), JSON.stringify(master.added));
    const example = plan.configChanges.find(item => item.file === 'config/my/EXAMPLE.json');
    assert.ok(example && example.added.includes('reporting.token'), JSON.stringify(example && example.added));
    assert.deepEqual(example.secretNames.added, ['$secret:preview-store/token'], 'значение доступа называется именем, а не содержимым');
    const settings = plan.configChanges.find(item => item.file === '.gigacode/settings.json');
    assert.ok(settings && settings.keepsLocalFields, 'локальные поля конфигурационного файла подключений не теряются');
    assert.equal(plan.mcp.need, 'none');
    assert.equal(plan.mcp.approvalsOnly, true, 'серверы прежние — меняется только подтверждение секций');
    assert.ok(steps(plan).includes(STEPS.config) && steps(plan).includes(STEPS.approve));
    const actorOf = step => (plan.install.find(item => item.step === step) || {}).actor;
    assert.equal(actorOf(STEPS.config), 'agent', 'структуру конфигурации сверяет агент');
    assert.equal(actorOf(STEPS.accesses), 'human', 'значения доступа заводит человек');
    assert.equal(actorOf(STEPS.approve), 'consent', 'подтверждение серверов делает агент по явному согласию');
    assert.equal(actorOf(STEPS.restart), 'human', 'сессию перезапускает человек');
    assert.ok(plan.install.every(item => Object.values(STEPS).includes(item.step) && item.title), 'у каждого шага есть идентификатор из контракта и человеческая подпись');
    assert.ok(labels(plan).includes('Изменён пример настроек командного уровня'), 'пример настроек командного уровня назван по имени');
    assert.ok(labels(plan).includes('Добавлены настройки общего уровня — preview'), 'новый файл настроек назван своим уровнем и операцией, без пути к файлу');
    assert.ok(plan.entities.every(item => !item.name.includes('/')), 'в названиях сущностей нет путей файлов');
    assert.deepEqual(plan.recheckAfterUpdate, [], 'структура конфигурации не входит в снимок допуска');
    tellPlan(plan); agree(plan);
    const after = updatePlan(tmp);
    assert.equal(after.to.tag, 'v2.1.1');
    assert.ok(after.hints.some(hint => hint.includes('уже входит')), 'повторное обновление не нужно');
    assert.equal(after.updateOffered, false, 'выпуск уже вошёл в копию: предложения нет');
    assert.deepEqual(after.install, [], 'без предложения не предлагается и сверка готовности');
    assert.equal(after.mergeCheck.checked, false, 'вердикта слиянию без предложения нет');
    assert.ok(!('clean' in after.mergeCheck), 'отказ предпроверки не притворяется вердиктом «грязно»');
    assert.deepEqual(after.recheckAfterUpdate, [], 'свой сценарий от конфигурации не протух');
    tellResult(plan);
  });

  check('сценарий 2: изменён общий сценарий — без свежей публикации протухает, со свежей остаётся проверенным', () => {
    release('v2.1.2', 'Pull request #113: Общий сценарий: уточнена формулировка шага', () => {
      put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск уточнил формулировку шага.\n');
      const file = 'processes/sdd-stories-report/PROCESS.md';
      put(file, read(file) + '\nВыпуск уточнил формулировку шага.\n');
      // Выпуск приносит и перечитанное свидетельство: такой сценарий остаётся проверенным.
      const receipt = JSON.parse(read('processes/sdd-stories-report/publication.json'));
      const { hash } = require('../../tools/lib/runtime/run-storage');
      receipt.files[file] = hash(fs.readFileSync(path.join(tmp, file)));
      put('processes/sdd-stories-report/publication.json', JSON.stringify(receipt, null, 2) + '\n');
      // Свидетельство с чужим полем: штатная проверка выпуска отбрасывает такой снимок, и план
      // не вправе объявлять сценарий проверенным тем, что не пустит на допуске.
      const third = JSON.parse(read('processes/example/publication.json'));
      third.checkedBy = 'Проверка миграции';
      put('processes/example/publication.json', JSON.stringify(third, null, 2) + '\n');
      // Набор контекста лежит в папке уровня и называется своим именем, а не именем уровня.
      put('context/master/migration-probe/CONTEXT.md', '# Проверочный набор контекста\n');
    });
    const plan = updatePlan(tmp);
    assert.ok(plan.changes.processes.includes('processes/info-povod/PROCESS.md'));
    const stale = recheckOf(plan, 'info-povod');
    assert.ok(stale, 'общий сценарий без свежего свидетельства назван на перепроверку');
    assert.deepEqual(stale.changedFiles, ['processes/info-povod/PROCESS.md']);
    assert.equal(stale.owner, 'shared', 'общий сценарий перепроверяет тот, кто его ведёт');
    assert.equal(recheckOf(plan, 'sdd-stories-report'), null, 'сценарий со перечитанным свидетельством выпуска остаётся проверенным');
    const rejected = recheckOf(plan, 'example');
    assert.ok(rejected, 'свидетельство, которое штатная проверка не принимает, не оставляет сценарий проверенным');
    assert.match(rejected.publication, /штатную проверку/, 'находка названа причиной, а не служебным статусом');
    assert.equal(recheckOf(plan, OWN), null, 'свой сценарий не затронут: его файлы в выпуске не менялись');
    assert.ok(labels(plan).includes('Изменён сценарий sdd-stories-report'), 'правка определения названа изменением сценария');
    assert.ok(!labels(plan).includes('Изменён сценарий example'), 'правка одного файла свидетельства сценарий изменённым не называет');
    assert.ok(labels(plan).includes('Добавлен набор контекста migration-probe общего уровня'), 'набор контекста назван своим именем и уровнем');
    tellPlan(plan); agree(plan);
    const after = updatePlan(tmp);
    assert.equal(recheckOf(after, OWN), null);
    assert.ok(after.alreadyUnverified.some(item => item.process === 'example' && /штатную проверку/.test(item.publication)),
      'непригодное свидетельство переживает слияние как «непроверено сейчас», а не как потеря');
    tellResult(plan);
  });

  check('сценарий 3: изменено общее действие, которое использует личный сценарий', () => {
    release('v2.1.3', 'Pull request #114: Общее действие: добавлено поле входа', () => put('actions/edit-text/ACTION.md', read('actions/edit-text/ACTION.md') + '\nВыпуск уточнил состав входа.\n'));
    const plan = updatePlan(tmp);
    const stale = recheckOf(plan, OWN);
    assert.ok(stale, 'свой сценарий назван из-за смены общего действия');
    assert.deepEqual(stale.changedFiles, ['actions/edit-text/ACTION.md']);
    assert.equal(stale.own, true, 'устаревание посчитано по снимку самой копии: выпуск это свидетельство не перечитывал');
    assert.equal(stale.owner, 'personal', 'круг перепроверки делится по владению определением, а не по полю `own`');
    assert.ok(plan.alreadyUnverified.some(item => item.process === 'example' && /штатную проверку/.test(item.publication)),
      'сценарий с непригодным свидетельством остаётся в списке непроверенных, а не исчезает из плана');
    assert.deepEqual(plan.alreadyUnverified.filter(item => item.process === OWN), [], 'файлы копии совпадают со своим свидетельством');
    tellPlan(plan); agree(plan);
    const afterMerge = updatePlan(tmp);
    assert.ok(afterMerge.alreadyUnverified.some(item => item.process === OWN), 'после обновления свой сценарий действительно непроверен');
    tellResult(plan);
    human('Прогони свой сценарий ещё раз и опубликуй заново.');
    seedPublication(tmp, OWN, {});
    commit(`Личная копия: ${OWN} перепроверен после обновления`);
    const healed = updatePlan(tmp);
    assert.equal(recheckOf(healed, OWN), null, 'после перепроверки и нового допуска сценарий снова проверен');
    agent(`Твой сценарий ${OWN} опубликован заново: снимок совпадает с файлами, претензий нет.`);
  });

  check('сценарий 4: изменены общие скиллы и описание подключения', () => {
    release('v2.1.4', 'Pull request #115: Скиллы: дополнена инструкция настройки, добавлен проверочный скилл', () => {
      put('.gigacode/skills/rk-init/SKILL.md', read('.gigacode/skills/rk-init/SKILL.md') + '\n## Дополнение выпуска\n');
      put('.gigacode/skills/rk-preview/SKILL.md', '# Проверочный скилл\n');
      put('.gigacode/client/permissions.cjs', '// Правка разрешений клиента\n');
      put('docs/release-note.md', 'Заметка выпуска: сущности копии она не меняет.\n');
    });
    const skills = updatePlan(tmp);
    assert.ok(skills.outsideSnapshot.some(item => item.group === 'clientHooks'));
    assert.ok(!steps(skills).includes(STEPS.protection), 'изменение разрешений клиента не требует переустановки защиты Git');
    assert.ok(skills.changes.skills.some(file => file.startsWith('.gigacode/skills/')), 'скиллы попали в состав выпуска');
    // Правки вне сущностей человек слышит одной строкой, поэтому счётчик и список должны сходиться:
    // по одному только числу свернуть список по правилу 10/5 невозможно.
    assert.ok(skills.unlisted.includes('docs/release-note.md'), 'правка документов названа в списке правок вне сущностей');
    assert.equal(skills.unlistedFiles, skills.unlisted.length, 'счётчик правок вне сущностей равен отдаваемому списку');
    assert.ok(!labels(skills).some(label => label.includes('release-note')), 'правка вне сущности не притворяется сущностью');
    assert.ok(labels(skills).includes('Изменён скилл rk-init'), 'изменённый скилл назван именем');
    assert.ok(labels(skills).includes('Добавлен скилл rk-preview'), 'новая сущность названа добавленной');
    assert.ok(steps(skills).includes(STEPS.restart), 'клиент покажет скиллы после перезапуска');
    assert.equal(recheckOf(skills, OWN), null, 'скиллы не входят в снимок допуска');
    tellPlan(skills); agree(skills);
    const afterSkills = updatePlan(tmp);
    assert.equal(afterSkills.from.tag, 'v2.1.4', 'копия догнала выпуск скиллов');
    tellResult(skills);
    release('v2.1.5', 'Pull request #116: Описание подключения: добавлена операция календаря, убран проверочный скилл', () => {
      put('adapters/calendar/ADAPTER.md', read('adapters/calendar/ADAPTER.md') + '\n- calendar.freebusy\n');
      fs.rmSync(path.join(tmp, '.gigacode/skills/rk-preview/SKILL.md'));
    });
    const adapter = updatePlan(tmp);
    assert.ok(adapter.changes.adapters.includes('adapters/calendar/ADAPTER.md'));
    assert.ok(labels(adapter).includes('Изменено описание подключения calendar'), 'изменение подключения названо именем описания');
    assert.ok(labels(adapter).includes('Удалён скилл rk-preview'), 'снятая сущность названа удалённой');
    assert.deepEqual(adapter.recheckAfterUpdate, [], 'описание подключения не снимает допуск');
    assert.ok(adapter.adapterRisks.some(risk => risk.process === OWN && risk.action === 'create-meeting' && risk.adapter === 'calendar'), 'косвенный риск назван по цепочке сценарий → действие → подключение');
    assert.ok(adapter.hints.some(hint => hint.includes('живым прогоном')));
    tellPlan(adapter); agree(adapter);
    const afterAdapter = updatePlan(tmp);
    assert.equal(afterAdapter.from.tag, 'v2.1.5', 'копия догнала общий уровень');
    assert.equal(releaseState(tmp).newer, false, 'признак нового выпуска в проверке готовности погас');
    assert.ok(afterAdapter.hints.some(hint => hint.includes('уже входит')));
    tellResult(adapter);
    const spoken = dialogue.length;
    tellPlan(afterAdapter);
    assert.equal(dialogue.length, spoken, 'когда метки новее нет, повторное предложение не звучит');
    assert.ok(dialogue.some(line => line.who === 'Человек' && line.text.startsWith('Обнови')));
  });

  check('сценарий 5: источник цели — общий уровень или командный уровень', () => {
    // Копия без команды: уровень один, спрашивать об источнике не о чем.
    const noTeam = updatePlan(tmp);
    assert.equal(noTeam.own.dirty, false, 'перед проверкой источников дерево чистое');
    assert.deepEqual(noTeam.offers.map(item => item.level), ['shared'], 'без команды предлагается один уровень');
    assert.equal(noTeam.askSource, false);
    // Общий уровень есть, но ни одна его метка выпуска не достижима: цели нет, и план не строит
    // ни состав, ни шаги установки, ни вердикт предпроверки — молчание обеспечено кодом, а не текстом.
    const sharedRef = git('rev-parse', 'refs/remotes/origin/master');
    git('update-ref', 'refs/remotes/origin/master', git('commit-tree', git('rev-parse', `${sharedRef}^{tree}`), '-m', 'Общий уровень без помеченных выпусков'));
    try {
      const noTarget = updatePlan(tmp);
      assert.equal(noTarget.levels.shared.available, true, 'ссылка общего уровня прочитана, метки на ней кончились');
      assert.equal(noTarget.to.commit, null);
      assert.equal(noTarget.updateOffered, false);
      assert.equal(noTarget.route, null);
      assert.deepEqual(noTarget.entities, []);
      assert.deepEqual(noTarget.install, [], 'шаг сверки готовности не предлагается, когда предложения нет');
      assert.equal(noTarget.mergeCheck.checked, false);
      assert.ok(!('clean' in noTarget.mergeCheck));
      assert.ok(noTarget.hints.some(hint => hint.includes('обновлять нечего')));
      const spokenNoTarget = dialogue.length;
      tellPlan(noTarget);
      assert.equal(dialogue.length, spokenNoTarget, 'план без предложения не порождает реплик');
    } finally {
      git('update-ref', 'refs/remotes/origin/master', sharedRef);
    }
    // Команда выбрана, её ветка несёт свой выпуск поверх общего: цель берётся с командного уровня.
    git('switch', '-q', '-c', 'team-migrate', 'v2.1.5');
    put('config/team/config.json', JSON.stringify({ schemaVersion: 2, team: { id: 'migrate', name: 'Проверочная команда', owners: [] }, taskStores: [], codeStores: [], defaults: {} }, null, 2) + '\n');
    commit('Командный уровень: настройки команды migrate');
    git('tag', 'v2.1.6');
    git('update-ref', 'refs/remotes/origin/team-migrate', 'HEAD');
    git('switch', '-q', 'my');
    // Командный слой унаследован копией (в личном уровне появляется выбор команды),
    // а сам командный выпуск в копию ещё не сливался — он и есть предложение уровня.
    git('checkout', '-q', 'team-migrate', '--', 'config/team/config.json');
    put('config/my/config.json', JSON.stringify({ schemaVersion: 2, profile, teamId: 'migrate', storage: { mode: 'local' }, taskStores: [], codeStores: [], preferences: {} }, null, 2) + '\n');
    commit('Личная копия: выбрана команда migrate');
    const fromTeam = updatePlan(tmp);
    assert.deepEqual(fromTeam.offers.map(item => [item.level, item.tag, item.newerThanCopy]), [['shared', 'v2.1.5', false], ['team', 'v2.1.6', true]], 'новый выпуск только на командном уровне: предлагается он');
    assert.equal(fromTeam.askSource, false, 'выбора источника нет, когда новый выпуск один');
    assert.deepEqual({ to: fromTeam.to.tag, level: fromTeam.to.level }, { to: 'v2.1.6', level: 'team' });
    assert.equal(fromTeam.route.kind, 'team-to-personal');
    // Общий уровень уходит вперёд: разные новые выпуски на двух уровнях — источник выбирает человек.
    release('v2.1.7', 'Pull request #117: Общий сценарий: выпуск общего уровня поверх командного', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил ещё один шаг.\n'));
    const both = updatePlan(tmp);
    assert.equal(both.askSource, true, 'разные новые выпуски на двух уровнях — источник спрашивается');
    assert.deepEqual(both.offers.map(item => [item.level, item.newerThanCopy]), [['shared', true], ['team', true]]);
    assert.deepEqual({ to: both.to.tag, level: both.to.level }, { to: 'v2.1.7', level: 'shared' }, 'по умолчанию предлагается более старший по версии выпуск');
    assert.ok(both.hints.some(hint => hint.includes('спроси')));
    assert.equal(both.route.kind, 'shared-to-team-and-personal', 'командный уровень прочитан и не содержит общий выпуск — это отдельное основание');
    // Командная линия живёт отдельно: её сохранений в общем выпуске нет, и слияние их не принесёт.
    assert.deepEqual({ commits: both.teamUnreleased.commits, release: both.teamUnreleased.release }, { commits: 1, release: 'v2.1.6' },
      'сохранения командного уровня вне предлагаемого выпуска посчитаны и названы его выпуском');
    assert.ok(both.teamUnreleased.commitsLabel === '1 сохранение' && both.teamUnreleased.note, 'счётчик согласован с существительным и готов к показу');
    assert.ok(both.hints.some(hint => hint.includes('вне предлагаемого выпуска')), 'план требует произнести этот блок');
    tellPlan(both);
    assert.ok(dialogue.some(line => line.text.includes('На командном уровне есть 1 сохранение вне выпуска v2.1.7, последний выпуск уровня — v2.1.6')), 'человек слышит, что командной линии в этом обновлении нет');
    assert.ok(dialogue.some(line => line.text.includes('общий уровень — v2.1.7') && line.text.includes('командный уровень — v2.1.6')), 'человеку названы оба выпуска');
    human('Обновляй с общего уровня, командный догонит своим переносом.');
    // Неполученная ссылка командного уровня — не «команда не содержит»: о команде ничего не
    // утверждаем и перенос в командный уровень не предлагаем.
    const teamRefCommit = git('rev-parse', 'team-migrate');
    git('update-ref', '-d', 'refs/remotes/origin/team-migrate');
    try {
      const unread = updatePlan(tmp);
      assert.deepEqual({ available: unread.levels.team.available, contains: unread.route.teamContainsOffered }, { available: false, contains: null }, 'непрочитанный уровень ничего не утверждает о команде');
      assert.equal(unread.route.kind, 'shared-to-personal', 'перенос в командный уровень не предлагается');
      assert.ok(unread.hints.some(hint => hint.includes('не получена')));
      assert.ok(!unread.hints.some(hint => hint.includes('не содержит')), 'непрочитанное не выдаётся за отсутствие выпуска');
      assert.equal(unread.to.level, 'shared');
      assert.equal(unread.askSource, false, 'выбора источника нет, когда командный уровень не прочитан');
    } finally {
      git('update-ref', 'refs/remotes/origin/team-migrate', teamRefCommit);
    }
    const chosenTeam = updatePlan(tmp, 'v2.1.6');
    assert.equal(chosenTeam.askSource, false, 'раз человек выбрал уровень, вопрос не повторяется');
    assert.deepEqual({ to: chosenTeam.to.tag, level: chosenTeam.to.level }, { to: 'v2.1.6', level: 'team' });
    assert.equal(chosenTeam.route.kind, 'team-to-personal');
    assert.equal(chosenTeam.teamUnreleased, null, 'цель — конец командной линии: блока про командные сохранения нет');
    // Обратная сторона того же выбора: общий выпуск v2.1.7 в командный выпуск не входит, и человек,
    // выбравший командный уровень, слышит это до согласия на слияние.
    assert.ok(chosenTeam.sharedUnreleased && chosenTeam.sharedUnreleased.commits > 0 && chosenTeam.sharedUnreleased.release === 'v2.1.7',
      'общий выпуск вне выбранного командного посчитан и назван');
    assert.ok(chosenTeam.hints.some(hint => hint.includes('У общего уровня есть выпуск вне предлагаемого')), 'план требует произнести этот блок до согласия');
    tellPlan(chosenTeam);
    assert.ok(dialogue.some(line => line.text.includes('На общем уровне есть') && line.text.includes('последний выпуск уровня — v2.1.7')), 'человек слышит, какой общий выпуск он пропускает');
    // Личная копия слила общий выпуск: командный выпуск остался в стороне и новым не считается.
    git('merge', '-q', '--no-edit', '--no-verify', 'refs/tags/v2.1.7');
    const ahead = updatePlan(tmp);
    assert.equal(ahead.from.tag, 'v2.1.7');
    assert.equal(ahead.offers.find(item => item.level === 'team').newerThanCopy, false, 'командный выпуск не следует за текущим выпуском копии');
    assert.equal(ahead.askSource, false);
    assert.ok(ahead.hints.some(hint => hint.includes('уже входит')), 'повторного обновления с общего уровня не предлагается');
    assert.equal(ahead.updateOffered, false, 'копия догнала общий уровень: предложения и маршрута нет');
    assert.equal(ahead.route, null);
    assert.equal(releaseState(tmp).newer, false);
    // Порядок выпусков проверяется обязательно: цель, которая не следует за текущим выпуском копии
    // и уже не входит в её историю, даёт отказ, а не план с обратным диапазоном.
    assert.throws(() => updatePlan(tmp, 'v2.1.6'), /не следует за текущим выпуском/);
    assert.ok(updatePlan(tmp, 'v2.1.5').hints.some(hint => hint.includes('уже входит')), 'выпуск, уже вошедший в копию, — «обновлять нечего», а не отказ');
    tellResult(both);
  });

  check('сценарий 6: несохранённые личные правки не позволяют предложить слияние', () => {
    // Выпуск есть, но в копии лежат несохранённые правки: они не видны предпроверке слияния и
    // не возвращаются откатом, поэтому предложения слиться план не отдаёт.
    release('v2.2.0', 'Pull request #119: Общий сценарий: выпуск при несохранённых правках копии', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг при несохранённых правках.\n'));
    put(`processes/${OWN}/PROCESS.md`, read(`processes/${OWN}/PROCESS.md`) + '\nСвоя правка, ещё не сохранённая.\n');
    const dirty = updatePlan(tmp);
    assert.equal(dirty.updateOffered, true, 'новый выпуск есть');
    assert.equal(dirty.own.dirty, true);
    assert.equal(dirty.mergeOffered, false, 'пока есть несохранённое, слиться не предлагаем');
    assert.deepEqual(dirty.install[0].step, STEPS.save, 'сохранение — первый шаг, обязанный предшествовать слиянию');
    assert.equal(dirty.install[0].actor, 'human', 'правку сохраняет только человек');
    assert.equal(dirty.install[0].phase, PHASES.beforeMerge, 'шаг сам объявляет, что обязан предшествовать слиянию');
    assert.ok(dirty.install.slice(1).every(step => step.phase === PHASES.afterMerge), 'прочие шаги относятся к времени после слияния');
    assert.ok(dirty.hints.some(hint => hint.includes('несохранённые правки')));
    tellPlan(dirty);
    assert.ok(dialogue.some(line => line.text.includes('До обновления от тебя нужно: сохранить свои правки')), 'человек слышит, что его ждёт до обновления');
    assert.equal(dialogue[dialogue.length - 1].text, 'До обновления от тебя нужно: сохранить свои правки — пока они несохранены, слияние невозможно.', 'вопрос о согласии на слияние не звучит');
    human('Сохраняю свою правку.');
    commit('Личная копия: своя правка сохранена');
    const clean = updatePlan(tmp);
    assert.equal(clean.own.dirty, false);
    assert.equal(clean.mergeOffered, true, 'после сохранения предложение возвращается');
    assert.ok(!clean.install.some(step => step.step === STEPS.save), 'сохранение гасится вместе с фактом грязного дерева');
    tellPlan(clean); agree(clean); tellResult(clean);
  });

  check('сценарий 7: зависимости, записанные списком через тире, разбираются так же, как списком в строку', () => {
    const name = 'my-block-requires';
    assert.equal(kit(['definition', 'scaffold', '--stdin'], JSON.stringify({ process: name })).status, 0, 'каркас личного сценария создан');
    const file = `processes/${name}/PROCESS.md`;
    // Зависимости каркаса плюс общее действие подключения — и всё это записано списком через тире.
    put(file, read(file).replace(/^  actions: \[([^\]]*)\]/m, (all, list) => '  actions:\n'
      + [...list.split(',').map(item => item.trim()).filter(Boolean), 'create-meeting'].map(item => `    - ${item}`).join('\n')));
    seedPublication(tmp, name, {});
    commit('Личная копия: свой сценарий с зависимостями в блочной форме');
    release('v2.2.1', 'Pull request #120: Описание подключения: уточнён состав операций календаря', () => put('adapters/calendar/ADAPTER.md', read('adapters/calendar/ADAPTER.md') + '\n- calendar.events.share\n'));
    const plan = updatePlan(tmp);
    assert.ok(plan.adapterRisks.some(risk => risk.process === name && risk.action === 'create-meeting' && risk.adapter === 'calendar'),
      'блочная форма перечня действий даёт тот же косвенный риск подключения');
    tellPlan(plan);
  });

  check('сценарий 8: метка не по форме выпуска не становится выпуском и целью обновления', () => {
    // Снимок общего уровня помечен без третьей цифры и стоит в истории выше последнего выпуска.
    release('v2.3', 'Pull request #121: Поставка: снимок общего уровня', () => put('docs/release-note.md', 'Снимок общего уровня.\n'));
    const plan = updatePlan(tmp);
    assert.equal(plan.offers.find(item => item.level === 'shared').tag, 'v2.2.1', 'общий уровень предлагает выпуск, а не снимок');
    assert.equal(plan.to.tag, 'v2.2.1', 'целью остался последний выпуск по форме метки');
    assert.equal(releaseState(tmp).available, 'v2.2.1', 'проверка готовности копии тоже не считает снимок выпуском');
    // Выпуск по форме метки снова предлагается: фильтр не отбрасывает обновление целиком.
    release('v2.3.0', 'Pull request #122: Поставка: выпуск по форме метки', () => put('docs/release-note.md', 'Выпуск 2.3.0.\n'));
    const next = updatePlan(tmp);
    assert.equal(next.updateOffered, true, 'выпуск по форме метки предлагается');
    assert.equal(next.to.tag, 'v2.3.0', 'целью стал выпуск, а не стоящий ниже по истории снимок');
  });

  check('сценарий 9: привязка подключения из настройки копии разбирается, неразрешимая — называется', () => {
    // Копия заявляет подключение задач. Подключение кода не заведено: привязка к нему остаётся
    // неразрешённой и обязана прозвучать, а не превратиться в «рисков нет».
    const settings = JSON.parse(read('config/my/config.json'));
    settings.taskStores = [{ id: 'main', enabled: true, kind: 'jira', adapter: 'adapters/jira/ADAPTER.md', mcpServer: 'jira-sigma-alias', baseUrl: 'https://jira.example.invalid', projects: ['P'] }];
    put('config/my/config.json', JSON.stringify(settings, null, 2) + '\n');
    // Три действия берут подключение по-разному: из выбранного подключения копии, из невыбранного
    // подключения кода и словами с путём к описанию в середине фразы.
    const file = `processes/${OWN}/PROCESS.md`;
    put(file, read(file).replace(/^  actions: \[([^\]]*)\]/m, (all, list) => '  actions: ['
      + [...list.split(',').map(item => item.trim()).filter(Boolean), 'run-query', 'read-code-evidence', 'check-methodology'].join(', ') + ']'));
    seedPublication(tmp, OWN, {});
    commit('Личная копия: сценарий использует действия с разными привязками к подключению');
    assert.equal(JSON.parse(kit(['setup-status']).out).personalReady, true, 'настройка копии с заявленным подключением остаётся готовой');
    release('v2.4.0', 'Pull request #123: Подключения: уточнён состав операций трекера и страниц методик', () => {
      put('adapters/jira/ADAPTER.md', read('adapters/jira/ADAPTER.md') + '\n- issues.search\n');
      put('adapters/wiki-page/ADAPTER.md', read('adapters/wiki-page/ADAPTER.md') + '\n- page.read\n');
    });
    const plan = updatePlan(tmp);
    assert.ok(plan.adapterRisks.some(risk => risk.process === OWN && risk.action === 'run-query' && risk.adapter === 'jira'),
      'привязка вида taskStores[].adapter разрешается по подключениям настройки копии');
    assert.ok(plan.adapterRisks.some(risk => risk.process === OWN && risk.action === 'check-methodology' && risk.adapter === 'wiki-page'),
      'привязка, описанная словами с путём к описанию, читается по пути, а не по первому слову');
    assert.ok(plan.adapterUnresolved.some(item => item.process === OWN && item.action === 'read-code-evidence' && /codeStores/.test(item.note)),
      'привязка к подключению, которого в копии нет, названа неразрешённой');
    tellPlan(plan);
    assert.ok(dialogue.some(line => line.text.includes('read-code-evidence')), 'неразрешённая привязка звучит в отчёте человеку');
  });

  check('сценарий 10: правки вне снимка допуска и перевод алиаса на другой сервер не остаются без слова', () => {
    // Вне снимка допуска меняются расчёт копии, защита Git и выбор сервера при прежних ключах настроек.
    release('v2.5.0', 'Pull request #124: Расчёт копии: уточнён состав плана, алиас переведён на другой сервер', () => {
      put('.gigacode/hooks/pre-push', read('.gigacode/hooks/pre-push') + '\n# Правка защиты отправки\n');
      put('tools/lib/git/release-state.js', `${read('tools/lib/git/release-state.js')}\n// Проверка миграции: правка общего расчёта, свидетелем не покрывается.\n`);
      const master = JSON.parse(read('config/master/config.json'));
      master.mcpServersAlias['jira-sigma-alias'].defaultServer = 'rk-jira-alt';
      master.taskStores = [{ id: 'main', enabled: true, kind: 'jira', adapter: 'adapters/jira/ADAPTER.md', mcpServer: 'jira-sigma-alias', baseUrl: 'https://tracker-after.example.invalid' }];
      put('config/master/config.json', JSON.stringify(master, null, 2) + '\n');
    });
    const plan = updatePlan(tmp);
    assert.deepEqual(plan.recheckAfterUpdate, [], 'слепа зона есть: по этим правкам свидетель ничего не снимает');
    const platform = plan.outsideSnapshot.find(item => item.group === 'platform');
    assert.ok(steps(plan).includes(STEPS.protection), 'изменение pre-push требует переустановки защиты Git');
    assert.ok(platform && platform.files >= 1 && platform.note, 'правка общего расчёта названа блоком вне снимка');
    assert.equal(platform.filesLabel, '1 файл', 'счётчик готов к показу и согласован с существительным');
    assert.ok(plan.hints.some(hint => hint.includes('вне снимка допуска')), 'хинт требует произнести этот блок');
    const settings = plan.configChanges.find(item => item.file === 'config/master/config.json');
    assert.ok(settings.behavior.some(item => item.key === 'mcpServersAlias.jira-sigma-alias.defaultServer' && item.to === 'rk-jira-alt'),
      'перевод алиаса на другой сервер виден по значению, а не по набору ключей');
    assert.ok(!JSON.stringify(plan).includes('tracker-after.example.invalid'), 'адрес системы в план не выходит');
    assert.ok(plan.install.some(step => step.step === STEPS.config), 'смену настроек берёт на себя шаг сверки');
    tellPlan(plan);
    assert.ok(dialogue.some(line => line.text.includes('расчёт копии')), 'блок вне снимка звучит в отчёте человеку');
  });

  check('сценарий 11: общего файла, которого касалась копия, автоматическое разрешение не касается', () => {
    // Копия исправила документ набора — путь не свой, и по одному префиксу такая размолвка
    // уходила в takeIncoming. Собственная линия истории копии её теперь останавливает.
    put('.gigacode/references/update-copy.md', `${read('.gigacode/references/update-copy.md')}\nЛичная копия: своё уточнение формулировки шага.\n`);
    commit('Личная копия: своя правка общей методики');
    release('v2.6.0', 'Pull request #125: Методика обновления: уточнён порядок шагов', () => {
      put('.gigacode/references/update-copy.md', `${read('.gigacode/references/update-copy.md')}\nОбщий уровень: новый порядок шагов.\n`);
    });
    const file = '.gigacode/references/update-copy.md';
    const plan = updatePlan(tmp);
    assert.equal(plan.mergeCheck.checked, true, 'предпроверка слияния выполнена');
    assert.equal(plan.mergeCheck.clean, false, 'размолвка найдена');
    assert.equal(plan.mergeCheck.ownershipRead, true, 'собственная линия истории копии прочитана');
    assert.ok(plan.mergeCheck.conflicts.includes(file), JSON.stringify(plan.mergeCheck.conflicts));
    assert.ok(plan.mergeCheck.needsDecision.includes(file), 'затронутый копией файл остаётся решать человеку');
    assert.ok(!plan.mergeCheck.takeIncoming.includes(file), 'такой файл не берётся из выпуска молча');
    assert.deepEqual([...plan.mergeCheck.needsDecision].sort(), plan.mergeCheck.conflicts.slice().sort(),
      'ни одна найденная размолвка не осталась без адресата');
    tellPlan(plan);
  });

  check('сценарий 12: план только для личной копии, цель по ссылке остаётся ссылкой', () => {
    release('v2.6.1', 'Pull request #126: Общий сценарий: выпуск для проверки границ плана', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг для проверки границ плана.\n'));
    // Общий уровень получил правку, которую не помечали выпуском: у этой цели своей метки нет.
    release(null, 'Общий уровень: правка без метки выпуска', () => put('docs/probe-norelease.md', 'Проверка: правка общего уровня без метки выпуска.\n'));
    const target = git('rev-parse', 'refs/remotes/origin/master');
    // Цель, названная ссылкой без метки выпуска, остаётся ссылкой: план не выдаёт за версию ни строку
    // аргумента, ни ближайшую метку в истории цели.
    const byRef = updatePlan(tmp, target);
    assert.equal(byRef.to.tag, null, 'названная ссылкой цель не получает версию');
    assert.equal(byRef.to.ref, target, 'ссылка остаётся в плане и по ней считается состав');
    assert.ok(byRef.hints.some(hint => hint.includes('названа ссылкой')), 'план подсказывает, как назвать цель человеку');
    // Открытый прогон план называет до слияния, и завершает его только человек.
    put('outputs/probe-run/.run/state.json', JSON.stringify({ status: 'running' }) + '\n');
    try {
      const running = updatePlan(tmp);
      assert.deepEqual(running.openRuns.map(item => item.output), ['probe-run'], 'открытый прогон найден планом');
      assert.ok(running.install.some(step => step.step === STEPS.runs && step.actor === 'human'), 'открытый прогон завершает только человек');
    } finally { fs.rmSync(path.join(tmp, 'outputs', 'probe-run'), { recursive: true, force: true }); }
    // За пределами личной копии плана нет: общий уровень и отделённый указатель получают объяснённый отказ.
    git('switch', '-q', 'master');
    try { assert.throws(() => updatePlan(tmp), /в личной копии/, 'на общем уровне обновление не рассчитывают'); }
    finally { git('switch', '-q', 'my'); }
    git('checkout', '-q', '--detach');
    try { assert.throws(() => updatePlan(tmp), /отделённого указателя/, 'отделённый указатель не принимается за личную ветку'); }
    finally { git('switch', '-q', 'my'); }
    // Без единой метки выпуска текущий выпуск не определить: план говорит о неполноте состава,
    // а не считает изменения от неизвестно чего.
    const tags = git('for-each-ref', 'refs/tags', '--format=%(refname:short)%09%(objectname)')
      .split('\n').filter(Boolean).map(line => line.split('\t'));
    try {
      for (const [name] of tags) git('tag', '-d', name);
      assert.throws(() => updatePlan(tmp), /ни одной метки выпуска/, 'без меток выпуска состав не рассчитывается');
    } finally { for (const [name, oid] of tags) git('tag', name, oid); }
  });

  check('сценарий 13: размолвку на файле, полученном чужой веткой, план разрешает в пользу выпуска', () => {
    // Копия приняла правку общего документа чужой веткой: в собственной линии истории её нет, и
    // автоматически разрешается именно такая размолвка — то, что правил сам человек, останавливает.
    git('switch', '-q', '-c', 'probe-side');
    put('.gigacode/references/result-presentation.md', `${read('.gigacode/references/result-presentation.md')}\nЧужая ветка: своё замечание к правилу показа.\n`);
    commit('Чужая ветка: правка общего документа');
    git('switch', '-q', 'my');
    // Слияние без fast-forward: иначе своя линия копии остаётся предком выпуска, размолвки нет и
    // проверка прошла бы на пустом MergeIterator — не дожидаясь правки самого плана.
    git('merge', '-q', '--no-edit', '--no-verify', '--no-ff', 'probe-side');
    release('v2.7.0', 'Pull request #127: Правило показа: выпуск уточняет формулировку', () => {
      put('.gigacode/references/result-presentation.md', `${read('.gigacode/references/result-presentation.md')}\nОбщий уровень: новая формулировка правила.\n`);
    });
    const file = '.gigacode/references/result-presentation.md';
    const plan = updatePlan(tmp);
    assert.ok(plan.changes.references.includes(file), 'правка общего справочника попала в свою группу состава');
    offeredChanges = changesKeys(plan);
    assert.equal(plan.mergeCheck.checked, true, 'предпроверка слияния выполнена');
    assert.equal(plan.mergeCheck.clean, false, 'размолвка найдена');
    assert.equal(plan.mergeCheck.ownershipRead, true, 'собственная линия прочитана и этого файла в ней нет');
    assert.ok(plan.mergeCheck.takeIncoming.includes(file), 'правку чужой ветки план не считает своей');
    assert.ok(!plan.mergeCheck.needsDecision.includes(file), 'человека не спрашивают про чужую правку');
  });

  check('сценарий 13б: размолвку на перечитанном копией снимке допуска общий файл не решает сам', () => {
    // Снимок допуска общего сценария лежит на общем пути, но копия обновляла его сама. Префикса пути
    // тут мало: автоматом брать версию выпуска нельзя, правку делал человек.
    const file = 'processes/sdd-stories-report/publication.json';
    put(file, JSON.stringify(JSON.parse(read(file)), null, 3) + '\n');
    commit('Личная копия: снимок допуска перечитан локально');
    release('v2.7.1', 'Pull request #132: Общий сценарий: выпуск приносит свой снимок допуска', () => {
      put(file, JSON.stringify(JSON.parse(read(file)), null, 4) + '\n');
    });
    const plan = updatePlan(tmp);
    assert.ok(plan.mergeCheck.conflicts.includes(file), 'размолвка на снимке допуска найдена');
    assert.ok(plan.mergeCheck.needsDecision.includes(file), 'её решает человек, а не план');
    assert.ok(!plan.mergeCheck.takeIncoming.includes(file), 'версию выпуска молча не берут');
  });

  check('сценарий 14: сохранения командного уровня вне предлагаемого выпуска названы числом', () => {
    // Команда выбрана, её ветка несёт несколько своих сохранений поверх общего выпуска. Обновление
    // с общего уровня их не приносит, и план обязан назвать это блоком — иначе «обновиться до v2.8.0»
    // читается как «взять самое новое и с общего, и с командного уровня».
    git('switch', '-q', '-c', 'team-count', 'v2.1.7');
    const teamCommit = n => { put('context/team/note.md', `Командная ветка: сохранение ${n}.\n`); commit(`Командный уровень: своё сохранение ${n}`); };
    teamCommit(1); teamCommit(2); teamCommit(3);
    git('update-ref', 'refs/remotes/origin/team-count', 'HEAD');
    git('switch', '-q', 'my');
    put('config/team/config.json', JSON.stringify({ schemaVersion: 2, team: { id: 'count', name: 'Проверочная команда count', owners: [] }, taskStores: [], codeStores: [], defaults: {} }, null, 2) + '\n');
    put('config/my/config.json', JSON.stringify({ schemaVersion: 2, profile, teamId: 'count', storage: { mode: 'local' }, taskStores: [], codeStores: [], preferences: {} }, null, 2) + '\n');
    commit('Личная копия: выбрана команда count');
    release('v2.8.0', 'Pull request #128: Общий сценарий: выпуск для проверки блока командной линии', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг для блока командной линии.\n'));
    const diverged = updatePlan(tmp);
    assert.equal(diverged.to.level, 'shared', 'целью остаётся общий выпуск');
    assert.deepEqual({ commits: diverged.teamUnreleased.commits, label: diverged.teamUnreleased.label },
      { commits: 3, label: 'На командном уровне есть 3 сохранения вне выпуска v2.8.0, последний выпуск уровня — v2.1.7' },
      'посчитаны сохранения командной ветки, назван предлагаемый выпуск и последняя метка командной ветки');
    assert.equal(diverged.teamUnreleased.commitsLabel, '3 сохранения', 'счётчик согласован с существительным');
    assert.equal(diverged.sharedUnreleased, null, 'цель — последний общий выпуск: зеркального блока про общий уровень нет');
    tellPlan(diverged);
    assert.ok(dialogue.some(line => line.text.includes('На командном уровне есть 3 сохранения вне выпуска v2.8.0')), 'блок звучит в отчёте человеку');
    // Команда догнала цель: блока нет — ложная тревога была бы хуже молчания.
    const caught = git('rev-parse', 'refs/remotes/origin/team-count');
    try {
      git('update-ref', 'refs/remotes/origin/team-count', 'refs/tags/v2.8.0^{}');
      const caughtUp = updatePlan(tmp);
      assert.equal(caughtUp.teamUnreleased, null, 'команда содержит предлагаемый выпуск: блока нет');
      assert.equal(caughtUp.route.kind, 'shared-to-personal', 'команда цель уже содержит — выпуск всё равно приходит с общего уровня прямо в копию');
      // Ветка уровня без единой метки в истории: правки там есть, а выпуска нет — тот же блок
      // называется без версии, а не молча или выдуманной версией. Коммит без родителя даёт тот же
      // случай, что ветка, заведённая до первого выпуска.
      const noRelease = git('commit-tree', git('rev-parse', 'refs/tags/v2.8.0^{tree}'), '-m', 'Командный уровень: правки без метки выпуска');
      git('update-ref', 'refs/remotes/origin/team-count', noRelease);
      const untagged = updatePlan(tmp);
      assert.deepEqual({ commits: untagged.teamUnreleased.commits, release: untagged.teamUnreleased.release }, { commits: 1, release: null },
        'ветка без метки выпуска называется правками без выпуска');
      tellPlan(untagged);
      assert.ok(dialogue.some(line => line.text.includes('выпуска на уровне ещё нет')), 'выпуск не выдумывается там, где его нет');
    } finally { git('update-ref', 'refs/remotes/origin/team-count', caught); }
  });

  check('сценарий 15: копия на командном выпуске не даёт отказа, пока общий уровень его не содержит', () => {
    // Команда выпустила свою версию поверх общего выпуска, и копия слила именно её. Общий уровень тем
    // временем ушёл своей линией: его новый выпуск не продолжает историю копии. План выбирает цель сам,
    // поэтому обязан назвать отсутствие обновления, а не отказываться — жёсткий отказ остаётся за целью,
    // которую человек назвал словами.
    const said = dialogue.length;
    git('switch', '-q', '-c', 'team-count-release', 'v2.8.0');
    put('context/team/note.md', 'Командный выпуск: своё уточнение порядка шага.\n');
    commit('Командный уровень: свой выпуск поверх общего');
    git('tag', 'v2.9.0');
    git('update-ref', 'refs/remotes/origin/team-count', 'HEAD');
    git('switch', '-q', 'my');
    // Копия догоняет командный выпуск уже с решёнными сходностями сценариев 11–13б — иначе проверка
    // маршрута упёрлась бы в размолвку, которую здесь не проверяют.
    takeRelease('refs/tags/v2.9.0');
    release('v2.10.0', 'Pull request #129: Общий сценарий: выпуск своей линией после командного выпуска', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг для расходящейся линии.\n'));
    const split = updatePlan(tmp);
    assert.equal(releaseState(tmp).newer, false, 'проверенное расхождение истории отличается от отказа Git');
    assert.equal(split.to.tag, 'v2.10.0', 'план прочитал новый общий выпуск');
    assert.equal(split.updateOffered, false, 'он не продолжает историю копии: предложения нет');
    assert.equal(split.route, null);
    assert.equal(split.sharedUnreleased, null, 'план без предложения блоков не выдумывает: причина — в подсказке');
    assert.ok(split.hints.some(hint => hint.includes('в стороне от истории копии')), 'причина отсутствия обновления названа');
    // Форма ответа не зависит от исхода: пустой состав держит тот же набор групп, что и заполненный,
    // и пуст по всем ним — иначе читатель состава падает именно там, где предложения нет.
    assert.deepEqual(changesKeys(split), offeredChanges, 'план без предложения отвечает тем же набором групп состава');
    assert.ok(emptyChanges(split.changes), 'пустой состав не содержит файлов ни в одной группе');
    tellPlan(split);
    assert.equal(dialogue.length, said, 'план без предложения не даёт ни состава, ни вопроса о слиянии: реплику о причине диктует скилл по `hints`');
    assert.throws(() => updatePlan(tmp, 'v2.10.0'), /не следует за текущим выпуском/, 'названная человеком цель в стороне по-прежнему даёт отказ');
    // Блок-зеркало принадлежит выбору уровня: копия догнала общий выпуск, и названная цель старше его
    // последней метки. Уровень план привязывает к коммиту предложения уровня, поэтому такая цель
    // остаётся «названной целью», а не предложением общего уровня — и тем более не потерей между уровнями.
    git('merge', '-q', '--no-edit', '--no-verify', 'refs/tags/v2.10.0');
    release('v2.11.0', 'Pull request #130: Общий сценарий: выпуск для проверки молчания блока-зеркала', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг для молчания блока.\n'));
    release('v2.12.0', 'Pull request #131: Общий сценарий: последний выпуск уровня', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил ещё один шаг для последней метки.\n'));
    const staleTarget = updatePlan(tmp, 'v2.11.0');
    assert.deepEqual({ to: staleTarget.to.tag, level: staleTarget.to.level }, { to: 'v2.11.0', level: 'custom' },
      'цель старше последней метки уровня: предложением этого уровня она не становится');
    assert.equal(staleTarget.sharedUnreleased, null, 'блок про пропущенный общий выпуск принадлежит выбору уровня, а не названной цели');
    assert.ok(!staleTarget.hints.some(hint => hint.includes('У общего уровня есть выпуск вне предлагаемого')), 'план не требует произносить блок при цели своего уровня');
    const saidStale = dialogue.length;
    tellPlan(staleTarget);
    assert.ok(!dialogue.slice(saidStale).some(line => line.text.includes('На общем уровне есть')), 'и в отчёте человеку этот блок не звучит');
  });

  check('сценарий 16: отказ git о метках отличим от «меток нет»', () => {
    // Пустой ответ команды означает «помеченных выпусков нет», а не выполнившаяся команда — «сведений
    // нет». Если смешать, человек услышит «обновлять нечего» там, где ничего не читалось.
    const head = git('rev-parse', 'HEAD');
    const { releaseTags, newestRelease } = require('../../tools/lib/git/release-tags');
    // Бегунок читает ту же копию, подменяя ответ только названным командой: фиктивный git не должен
    // случайно ожить или замолчать там, где это не проверяется.
    const emptyRefListing = (...args) => (args[0] === 'for-each-ref' ? '' : git(...args));
    const tagsUnreadable = (...args) => (args[0] === 'rev-parse' ? git(...args) : null);
    assert.equal(newestRelease(emptyRefListing, head), null, 'пустой ответ читается как «выпусков нет»');
    assert.throws(() => newestRelease(tagsUnreadable, head), /Метки выпуска не прочитаны/, 'отказ команды бросается, а не становится пустым списком');
    assert.equal(releaseTags(tagsUnreadable), null, 'отличимый исход хранится и в самом списке меток');
    const noTags = releaseState(tmp, emptyRefListing);
    const unreadable = releaseState(tmp, tagsUnreadable);
    assert.equal(noTags.newer, false);
    assert.ok(noTags.note.includes('не найдено'), 'на пустом ответе утверждение о новизне уместно');
    assert.deepEqual({ current: unreadable.current, available: unreadable.available, newer: unreadable.newer }, { current: null, available: null, newer: false },
      'на отказе ни текущий выпуск, ни новый не выдумываются');
    assert.ok(unreadable.note.includes('не прочитаны'), 'человек слышит про непрочитанные метки, а не про отсутствие нового выпуска');
    // Тот же отказ на пути плана: план — читающая команда и не имеет права падать. Ветку, коммит,
    // состояние дерева и форму конфигурационного файла план читает по-настоящему, иначе проверялся бы
    // отказ ветки или отказ формы, а не отказ меток.
    const planTagsUnreadable = (...args) => (['symbolic-ref', 'rev-parse', 'status', 'ls-tree'].includes(args[0]) ? rawGit(...args) : null);
    const refused = updatePlan(tmp, null, planTagsUnreadable);
    assert.equal(refused.updateOffered, false, 'отказ читается как «предложения нет», а не как падение команды или «обновлять нечего»');
    assert.ok(refused.hints.some(hint => hint.includes('Метки выпуска не прочитаны')), 'причина отказа названа в подсказке плана');
    assert.deepEqual(changesKeys(refused), offeredChanges, 'план на отказе отвечает тем же набором групп состава');
    assert.ok(emptyChanges(refused.changes), 'и на отказе состав пуст по всем группам');
    assert.equal(refused.mergeCheck.checked, false, 'предпроверку слияния без прочитанных меток не проводят');
  });

  check('сценарий 17: правку блоков клиента прячут на время слияния и возвращают по адресу', () => {
    // Живое состояние копии: клиент дописал блок разрешений в унаследованный конфигурационный файл
    // подключений. Сохранить такую правку человеку нечем — коммит отклоняет подготовленный файл, пока в
    // нём есть локальные разрешения, — поэтому обновление обязано спрятать её на время слияния и вернуть
    // после. Проверка готовности называет это состояние штатным, и план обязан вести себя так же.
    const shared = JSON.parse(read(SETTINGS_FILE));
    const blocks = { allow: ['Bash(git status *)'], deny: [] };
    const withBlocks = value => JSON.stringify({ ...value, permissions: blocks }, null, 2) + '\n';
    const tracked = () => git('show', `HEAD:${SETTINGS_FILE}`);
    const stashRef = () => { try { return git('rev-parse', '-q', '--verify', 'refs/stash') || null; } catch { return null; } };
    const stashList = () => git('stash', 'list', '--format=%H%x00%gd%x00%s')
      .split('\n').filter(Boolean).map(line => {
        const [oid, ref, message] = line.split('\0');
        return { oid, ref, message };
      });
    const stashRefOf = oid => stashList().find(entry => entry.oid === oid)?.ref;
    let stashNo = 0;
    const hideBlocks = message => {
      const before = stashRef();
      // Без номера два одинаковых снимка за одну секунду могут получить один и тот же OID.
      stashNo += 1;
      git('stash', 'push', '-q', '-m', `${message} #${stashNo}`, '--', SETTINGS_FILE);
      const after = stashRef();
      return { before, after, created: after !== before };
    };
    const applyBlocks = captured => {
      const ref = stashRefOf(captured.after);
      assert.ok(ref, 'запись скрытия найдена в стеке по своему коммиту');
      try { git('stash', 'apply', ref); return { ref, clean: true }; } catch { return { ref, clean: false }; }
    };
    kit(['hooks-install']);
    assert.equal(updatePlan(tmp).own.dirty, false, 'перед правкой блоков клиента дерево копии чисто');
    // Выпуск, который этот файл не трогает: прятать нечего, слияние проходит поверх правки, и правка
    // остаётся на месте — проверяется фактическое слияние, а не обещание плана.
    release('v2.13.0', 'Pull request #132: Общий сценарий: выпуск при правке блоков клиента в конфигурации', () => put('processes/info-povod/PROCESS.md', read('processes/info-povod/PROCESS.md') + '\nВыпуск добавил шаг при правке блоков клиента.\n'));
    put(SETTINGS_FILE, withBlocks(shared));
    const quiet = updatePlan(tmp);
    assert.equal(quiet.updateOffered, true, 'новый выпуск есть');
    assert.deepEqual(quiet.own.settings, { client: true, unsaveable: false, unshapeable: false, untracked: false, staged: false, blocking: false }, 'план различает правку только блоков клиента');
    assert.equal(quiet.own.dirty, false, 'правка блоков клиента не считается несохранённой — её сохранить нельзя');
    assert.equal(quiet.mergeOffered, true, 'слияние предлагается, несмотря на правку блоков клиента');
    assert.ok(!quiet.install.some(item => item.step === STEPS.hideSettings), 'выпуск не трогает файл — холостого цикла сокрытия нет');
    assert.ok(!quiet.install.some(item => item.step === STEPS.save), 'сохранять человеку нечего');
    assert.ok(quiet.hints.some(hint => hint.includes('блоки клиента')), 'план объясняет, что это за правка');
    assert.ok(!quiet.hints.some(hint => hint.includes('несохранённые правки')), 'требования сохранить не звучит');
    // Пустой вывод дерева («путь не отслеживается») отличается и от записи о файле, и от отказа: у
    // такой правки своя форма ответа, она не требует сохранения и не мешает слиянию.
    const absentFromTree = updatePlan(tmp, null, (...args) => (args[0] === 'ls-tree' && args.includes(SETTINGS_FILE) ? '' : rawGit(...args)));
    assert.deepEqual({ untracked: absentFromTree.own.settings.untracked, dirty: absentFromTree.own.dirty }, { untracked: true, dirty: false },
      'пустой вывод дерева — путь не отслеживается, сохранения не требуется');
    assert.equal(absentFromTree.mergeOffered, true, 'неотслеживаемый файл не отменяет предложение слияния');
    assert.ok(absentFromTree.hints.some(hint => hint.includes('нет в дереве этой ветки')), 'план называет неотслеживаемый путь своими словами');
    assert.ok(!absentFromTree.hints.some(hint => hint.includes('несохранённые правки')), 'и для него требования сохранить не звучит');
    const unreadableTree = updatePlan(tmp, null, (...args) => (args[0] === 'ls-tree' && args.includes(SETTINGS_FILE) ? null : rawGit(...args)));
    assert.deepEqual({ untracked: unreadableTree.own.settings.untracked, blocking: unreadableTree.own.settings.blocking }, { untracked: false, blocking: true },
      'отказ прочесть дерево не выдаётся за неотслеживаемый путь');
    const spoken = dialogue.length;
    tellPlan(quiet);
    assert.ok(dialogue.slice(spoken).some(line => line.text.includes('Обновить копию до этой версии')), 'предложение слияния прозвучало');
    assert.ok(!dialogue.slice(spoken).some(line => line.text.includes('сохранить свои правки')), 'человека не просят сохранять то, что не сохраняется');
    // Смешанная правка (общие ключи вместе с блоками клиента) сохранению не поддаётся по той же причине,
    // поэтому план ведёт её тем же агентским путём и не требует невозможного.
    put(SETTINGS_FILE, JSON.stringify({ ...shared, permissions: blocks, newSharedKey: true }, null, 2) + '\n');
    const mixed = updatePlan(tmp);
    assert.equal(mixed.own.settings.unsaveable, true, 'правка вне блоков при наличии разрешений — тоже агентская');
    assert.equal(mixed.own.dirty, false, 'несохраняемая правка этого файла не считается несохранённой');
    assert.equal(mixed.mergeOffered, true, 'она не блокирует слияние');
    assert.ok(mixed.hints.some(hint => hint.includes('общие ключи')), 'план называет смешанную правку и её исход');
    // Выполнимость требования «сохрани» проверяется настоящим коммитом, а не `--no-verify`: защита
    // отклоняет подготовленный файл по одному наличию локальных разрешений.
    git('add', '--', SETTINGS_FILE);
    let rejected = null;
    try { execFileSync('git', ['commit', '-q', '-m', 'Смешанная правка настроек'], { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { rejected = `${error.stdout || ''}${error.stderr || ''}`; }
    git('reset', '-q', '--', SETTINGS_FILE);
    assert.ok(rejected !== null, 'такую правку действительно нечем сохранить — коммит её отклоняет');
    assert.match(rejected, /permissions/, 'отказ называет причиной локальные разрешения');
    // Та же правка общих ключей без блоков клиента остаётся обычной сохраняемой: она блокирует слияние.
    put(SETTINGS_FILE, JSON.stringify({ ...shared, onlySharedKey: true }, null, 2) + '\n');
    const blocking = updatePlan(tmp);
    assert.equal(blocking.own.dirty, true, 'изменение общего ключа — сохраняемая правка');
    assert.equal(blocking.mergeOffered, false, 'пока сохраняемое не сохранено, слияния не предлагают');
    assert.deepEqual(blocking.install[0].step, STEPS.save, 'первым остаётся шаг сохранения');
    takeRelease('refs/tags/v2.13.0');
    assert.equal(releaseState(tmp).current, 'v2.13.0', 'слияние не задевает файл настроек и проходит поверх его правки');
    assert.equal(JSON.parse(read(SETTINGS_FILE)).onlySharedKey, true, 'несохранённая правка общих ключей после слияния на месте');
    git('checkout', '-q', 'HEAD', '--', SETTINGS_FILE);
    // Чужая запись в стеке: возврат обязан вернуть свою правку и не тронуть чужую. Правка берётся из
    // отслеживаемого файла, чтобы не добавлять в свою ветку второй коммит — слияние предлагают только
    // при единственном собственном сохранении.
    const povod = 'processes/info-povod/PROCESS.md';
    put(povod, `${read(povod)}правка человека\n`);
    git('stash', 'push', '-q', '-m', 'правку человека', '--', povod);
    // Различимость двух исходов поиска — обе половины: живая команда и чужая запись в стеке дают
    // «своих записей нет», а не «список не прочитан». Без этой половины ассерт на нечитаемость ничего
    // не стоит — он проходил бы и на всегда падающей команде.
    const foreign = updatePlan(tmp);
    assert.equal(foreign.own.hiddenSettings.readable, true, 'живая команда читает список стека');
    assert.equal(foreign.own.hiddenSettings.found, false, 'чужая запись стека не считается спрятанной правкой блоков клиента');
    // Выпуск меняет общие ключи конфигурационного файла: только тогда слияние задевает файл, и скрытие нужно.
    release('v2.14.0', 'Pull request #133: Общие настройки: выпуск меняет конфигурационный файл подключений', () => put(SETTINGS_FILE, JSON.stringify({ probeRelease: 'v2.14.0', ...shared }, null, 2) + '\n'));
    put(SETTINGS_FILE, withBlocks(shared));
    const hidden = updatePlan(tmp);
    assert.equal(hidden.mergeOffered, true, 'правка блоков клиента не мешает предложить слияние');
    const hider = hidden.install.find(item => item.step === STEPS.hideSettings);
    const retaker = hidden.install.find(item => item.step === STEPS.restoreSettings);
    assert.deepEqual([hider?.actor, hider?.phase], ['agent', PHASES.beforeMerge], 'скрытие выполняет агент, и оно предшествует слиянию');
    assert.deepEqual([retaker?.actor, retaker?.phase], ['agent', PHASES.afterMerge], 'возврат — отдельный шаг после слияния, а не обещание внутри шага скрытия');
    assert.ok((hider?.reason || '').includes('выпуск меняет этот файл'), 'причина скрытия различает выпуск, который трогает файл');
    // Просьба сохранить не ставится перед сокрытием: иначе в копии с прочими правками человек уперётся
    // в отказ коммита раньше, чем агент успеет спрятать то, что сохранить нельзя.
    put('notes.md', 'правку своей копии\n');
    const ordered = updatePlan(tmp);
    const hideIndex = ordered.install.findIndex(item => item.step === STEPS.hideSettings);
    const saveIndex = ordered.install.findIndex(item => item.step === STEPS.save);
    assert.equal(ordered.own.dirty, true, 'прочие несохранённые правки по-прежнему считаются');
    assert.ok(hideIndex >= 0 && saveIndex > hideIndex, 'сокрытие идёт раньше просьбы сохранить');
    fs.rmSync(path.join(tmp, 'notes.md'));
    const captured = hideBlocks('rk-update: v2.14.0');
    assert.ok(captured.created, 'скрытие создало собственную запись стека');
    assert.equal(JSON.parse(read(SETTINGS_FILE)).permissions, undefined, 'правка ушла из рабочего дерева');
    const repeated = hideBlocks('rk-update: повтор');
    assert.equal(repeated.created, false, 'повтор скрытия при уже чистой правке не создаёт запись');
    assert.equal(repeated.after, captured.after, 'ссылка стека не изменилась — возврата вслепую не готовится');
    // Своя запись в стеке, а блоки снова в рабочем файле: возврата до слияния здесь не хватает —
    // выпуск перезаписывает эти блоки, и на грязном файле `git merge` откажет. План обязан спрятать
    // правку заново, соединив содержимое с прежней записью, иначе первая запись осиротеет.
    put(SETTINGS_FILE, withBlocks(shared));
    const twice = updatePlan(tmp);
    assert.equal(twice.own.hiddenSettings.found, true, 'своя запись видна и при грязной правке блоков клиента');
    assert.equal(twice.own.hiddenSettings.count, 1, 'до нового сокрытия в стеке лежит одна своя запись');
    assert.equal(twice.mergeOffered, true, 'правка блоков клиента по-прежнему не мешает предложить слияние');
    const refold = twice.install.find(item => item.step === STEPS.hideSettings);
    assert.deepEqual([refold?.actor, refold?.phase], ['agent', PHASES.beforeMerge], 'сокрытие поверх незакрытой записи идёт до слияния');
    assert.match(refold?.reason || '', /подними её по пометке/, 'сокрытие соединяет содержимое с прежней записью');
    assert.match(refold?.reason || '', /прежнюю запись сними только после сверки/, 'и снимает прежнюю запись, чтобы не осталось двух');
    assert.match(twice.install.find(item => item.step === STEPS.restoreSettings).reason, /из оставшейся записи/, 'возврат указывает на новую запись вместо прежней');
    assert.ok(twice.hints.some(hint => hint.includes('в одну новую запись')), 'подсказка описывает повторное сокрытие вместо возврата');
    assert.ok(!twice.hints.some(hint => hint.includes('верни её до прочих шагов')), 'подсказка не зовёт возвращать блоки до такого слияния');
    // Соединение выполняется теми же командами, что предписывает шаг: новая запись прячет блоки,
    // прежняя снимается по своему коммиту, и остаётся ровно одна запись на одну правку.
    const fold = hideBlocks('rk-update: v2.14.0');
    assert.equal(fold.created, true, 'сокрытие поверх незакрытой записи создаёт новую запись');
    git('stash', 'drop', '-q', stashRefOf(captured.after));
    const refolded = updatePlan(tmp);
    assert.deepEqual([refolded.own.hiddenSettings.found, refolded.own.hiddenSettings.count], [true, 1],
      'после соединения в стеке одна своя запись — осиротевшей нет');
    assert.ok(!refolded.install.some(item => item.step === STEPS.hideSettings), 'после соединения прятать больше нечего');
    assert.equal(refolded.mergeOffered, true, 'на соединённом дереве слияние по-прежнему предлагается');
    assert.ok(!git('status', '--porcelain', '--', SETTINGS_FILE), 'рабочий файл чист — на таком слияние проходит');
    const interrupted = updatePlan(tmp);
    assert.equal(interrupted.own.hiddenSettings.found, true, 'прерванное обновление находимо: план видит спрятанную запись');
    assert.ok(!interrupted.install.some(item => item.step === STEPS.hideSettings), 'вторично прятать нечего');
    assert.ok(interrupted.install.some(item => item.step === STEPS.restoreSettings), 'шаг возврата остаётся, пока содержимое не вернули');
    // Время шага читается по фазе и заголовку: этот выпуск меняет тот же файл, поэтому возврат его
    // ЖДЁТ. Вернуть блоки раньше — значит вернуть в рабочее дерево правку, которую выпуск
    // перезаписывает, и `git merge` на грязном файле откажет вместо того, чтобы принести новые блоки.
    const waiting = interrupted.install.find(item => item.step === STEPS.restoreSettings);
    assert.deepEqual([waiting.phase, waiting.title], [PHASES.afterMerge, STEP_TITLES[STEPS.restoreSettings]], 'шаг возврата ждёт слияния, которое меняет этот файл');
    assert.match(waiting.reason, /слияние на таком файле отказывает/, 'причина шага называет цену возврата до такого слияния');
    // «Сверить нечем» отличается от «не возвращено»: методика обещает при нечитаемой стороне null.
    // Рабочий файл удалён — сравнивать не с чем, а долг возврата остаётся.
    fs.rmSync(path.join(tmp, SETTINGS_FILE));
    const unreadableBack = updatePlan(tmp);
    assert.equal(unreadableBack.own.hiddenSettings.found, true, 'запись при удалённом файле остаётся находимой');
    assert.equal(unreadableBack.own.hiddenSettings.matchesWorktree, null, 'сверить возврат нечем — это null, а не «не возвращено»');
    assert.ok(unreadableBack.hints.some(hint => hint.includes('сверить содержимое нечем')), 'план говорит про нечитаемость вместо вердикта о возврате');
    assert.match(unreadableBack.install.find(item => item.step === STEPS.restoreSettings).reason, /сверить нечем/, 'шаг возврата называет, что сверку выполнить нечем');
    git('checkout', '-q', 'HEAD', '--', SETTINGS_FILE);
    takeRelease('refs/tags/v2.14.0');
    // Сбой сразу после слияния: обновление слилось, а блоки остались в стеке. Пока долг не закрыт,
    // выходит выпуск, который этот файл не трогает, — ждать такого слияния нечего, и план отдаёт шаг
    // со временем «сейчас»: копия всё это время живёт без блоков клиента.
    release('v2.14.1', 'Pull request #135: Общие документы: выпуск конфигурационный файл подключений не трогает', () => put('about/hidden-probe.md', 'правка без конфигурационного файла\n'));
    const overdue = updatePlan(tmp);
    assert.equal(overdue.mergeOffered, true, 'новый выпуск по-прежнему предлагают');
    assert.equal(overdue.changes.settings.changed, false, 'и этот выпуск файл подключений не меняет');
    const late = overdue.install.find(item => item.step === STEPS.restoreSettings);
    assert.deepEqual([late.phase, late.title], [PHASES.now, RESTORE_NOW_TITLE], 'возврат долга не ждёт слияния, которое файла не касается');
    assert.match(late.reason, /это слияние конфигурационный файл не меняет/, 'причина шага называет основание не ждать слияния');
    // Возврат идёт по новой записи: прежняя снята ещё на шаге сокрытия, и по её коммиту в стеке уже
    // ничего нет — возврат по ней был бы возвратом вслепую.
    const back = applyBlocks(fold);
    assert.ok(back.clean, 'возврат своей записи прошёл без размолвки');
    git('stash', 'drop', back.ref);
    const returned = JSON.parse(read(SETTINGS_FILE));
    assert.deepEqual(returned.permissions, blocks, 'блоки клиента вернулись в рабочем файле');
    assert.equal(returned.probeRelease, 'v2.14.0', 'возврат не затёр правку выпуска');
    assert.ok(stashList().every(({ message }) => !message.includes('rk-update:')), 'запись скрытия снята со стека после возврата');
    assert.ok(stashList().some(({ message }) => message.includes('правку человека')), 'чужая запись стека не тронута');
    assert.ok(!read(povod).endsWith('правка человека\n'), 'применена своя запись, а не правка человека');
    const calm = updatePlan(tmp);
    assert.equal(calm.own.hiddenSettings.found, false, 'после возврата план больше не ждёт возврата');
    assert.equal(calm.own.settings.client, true, 'правка блоков клиента осталась в рабочем дереве');
    // Ветка размолвки возврата: выпуск изменил то же место файла, что и спрятанная правка.
    git('checkout', '-q', 'HEAD', '--', SETTINGS_FILE);
    release('v2.15.0', 'Pull request #134: Общие настройки: выпуск меняет то же место конфигурационного файла', () => put(SETTINGS_FILE, JSON.stringify({ probeRelease: 'v2.14.0', ...shared, tailKey: 'v2.15.0' }, null, 2) + '\n'));
    put(SETTINGS_FILE, withBlocks(JSON.parse(tracked())));
    const conflict = hideBlocks('rk-update: v2.15.0');
    takeRelease('refs/tags/v2.15.0');
    const messy = applyBlocks(conflict);
    assert.equal(messy.clean, false, 'размолвку возврата не глушат молча');
    assert.match(read(SETTINGS_FILE), /<<<<<<< /, 'файл остался с маркерами размолвки — её решают, а не считают возвращённым');
    const leftover = updatePlan(tmp);
    assert.equal(leftover.own.hiddenSettings.found, true, 'невозвращённая запись остаётся находимой для продолжения');
    assert.equal(leftover.own.hiddenSettings.matchesWorktree, null, 'файл с маркерами размолвки — «сверить нечем», а не «не возвращено»');
    assert.ok(leftover.hints.some(hint => hint.includes('спрятанная правка')), 'план напоминает о долге возврата до прочих шагов');
    // Долг доходит до агента шагом, а не только подсказкой: сбой сразу после слияния оставляет копию
    // именно в плане «обновлять нечего», где агент идёт по выданному списку шагов.
    assert.deepEqual(leftover.install.map(item => item.step), [STEPS.restoreSettings], 'план без предложения держит шаг возврата');
    assert.deepEqual(leftover.install.map(item => [item.phase, item.title]), [[PHASES.now, RESTORE_NOW_TITLE]],
      'в плане без слияния шаг возврата звучит «сейчас», а не «после слияния»');
    assert.match(leftover.install[0].reason, /слияния в этом плане нет/, 'причина шага называет отсутствие слияния');
    const owedNoTags = updatePlan(tmp, null, (...args) => (['symbolic-ref', 'rev-parse', 'status', 'stash', 'show'].includes(args[0]) ? rawGit(...args) : null));
    assert.ok(owedNoTags.install.some(item => item.step === STEPS.restoreSettings), 'тот же шаг доходит и до плана с непрочитанными метками');
    assert.ok(owedNoTags.install.every(item => item.step !== STEPS.restoreSettings || item.phase === PHASES.now),
      'и там шаг возврата не привязан к слиянию');
    // Размолвка оставляет путь неразрешённым: к версии выпуска файл возвращают с явным коммитом,
    // обычная откатка (`checkout -- <файл>`) на таком пути отказывает.
    git('checkout', '-q', 'HEAD', '--', SETTINGS_FILE);
    git('stash', 'drop', messy.ref);
    assert.ok(stashList().some(({ message }) => message.includes('правку человека')), 'разбор размолвки не тронул чужую запись');
    // Человеческие заголовки шагов живёт в одном месте: методика цитирует их дословно.
    const method = fs.readFileSync(path.join(tmp, '.gigacode', 'references', 'update-copy.md'), 'utf8').replace(/\s+/g, ' ');
    assert.ok(method.includes(`\`${STEP_TITLES[STEPS.hideSettings]}\``), 'методика цитирует заголовок шага скрытия');
    assert.ok(method.includes(`\`${STEP_TITLES[STEPS.restoreSettings]}\``), 'методика цитирует заголовок шага возврата');
    assert.ok(method.includes(`\`${RESTORE_NOW_TITLE}\``), 'методика цитирует заголовок шага возврата вне слияния');
    // Отказ прочесть запись файла в дереве выпуска — не вердикт о его форме: льготу он не даёт, но и
    // про «перестал быть обычным файлом» так не утверждают — правка остаётся сохраняемой.
    put(SETTINGS_FILE, withBlocks(JSON.parse(tracked())));
    // Разбор `-z` чувствителен к обрамлению: подмена обязана отдавать вывод без обрезки, иначе под
    // проверку попадает искажённый путь вместо задуманного состояния файла.
    const framed = rawGit('status', '--porcelain', '-z').split('\u0000');
    assert.deepEqual(framed.slice(0, 2), [' M ' + SETTINGS_FILE, ''], 'подмена сохраняет обрамление вывода статуса');
    const shapeUnreadable = updatePlan(tmp, null, (...args) => (args[0] === 'ls-tree' && args.includes(SETTINGS_FILE) ? null : rawGit(...args)));
    assert.equal(shapeUnreadable.own.settings.unshapeable, false, 'непроверенную форму плана не выдаёт за потерю формы');
    assert.deepEqual({ client: shapeUnreadable.own.settings.client, blocking: shapeUnreadable.own.settings.blocking }, { client: false, blocking: true },
      'без записи дерева правка файла остаётся обычной сохраняемой');
    // Паритет: отказ прочесть метки не меняет трактовку правки блоков клиента.
    put(SETTINGS_FILE, withBlocks(JSON.parse(tracked())));
    const planTagsUnreadable = (...args) => (['symbolic-ref', 'rev-parse', 'status', 'ls-tree'].includes(args[0]) ? rawGit(...args) : null);
    const refused = updatePlan(tmp, null, planTagsUnreadable);
    assert.equal(refused.own.dirty, false, 'отказ меток не меняет трактовку клиентской правки');
    assert.equal(refused.own.hiddenSettings.readable, false, 'непрочитанный список спрятанных правок отличается от «записей нет»');
    git('checkout', '-q', 'HEAD', '--', SETTINGS_FILE);
  });
} finally {
  const file = path.join(tmp, 'outputs', 'update-copy-migration', 'dialogue.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = ['# Диалог при обновлении личной копии (проверка миграции)', '', ...dialogue.map(({ who, text }) => `**${who}:** ${text}`)].join('\n\n') + '\n';
  fs.writeFileSync(file, text);
  const target = process.env.RK_DIALOGUE_OUT;
  const saved = target ? path.join(target, 'dialogue.md') : null;
  if (saved) { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, text); }
  console.log('\n--- диалог обновления ---\n' + dialogue.map(({ who, text }) => `${who}: ${text}`).join('\n') + '\n');
  console.log('сохранено: ' + file + (saved ? ' и ' + saved : ''));
  ctx.close();
}
