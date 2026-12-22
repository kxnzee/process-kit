'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { randomUUID } = require('node:crypto');
const { inside } = require('../core/safe-path');
const { atomic, lock } = require('../runtime/run-storage');
const { SETTINGS_FILE } = require('./gigacode-settings');
const { loadConfig, resolveProcess, FILES } = require('./config');
const { workspaceRoot, currentBranch, GitReadError } = require('../git/read');
const clientServers = require('../integrations/client-servers');
const clientSettings = require('../integrations/client-settings');
const mcpList = require('../integrations/mcp-list');
const clientCli = require('../integrations/client-cli');

// Поднятие серверов подтверждает живой ответ клиента (`mcp list`), имена и точки доступа берутся из
// сохранённых настроек копии и профиля. Сохранённый снимок ответа (--list) остаётся обходным путём
// для контура GigaCode Desktop, где подъём клиента перезаливает сессию. Сам интерфейс ищется по месту
// установки (integrations/client-cli.js): имя из PATH может вести к сборке, которая поднимает рабочий
// стол вместо командного режима.

function choicePrompt(config, item, system) {
  if (item.choices.length === 1) {
    const name = item.choices[0] === item.defaultServer ? 'проектное подключение' : `«${item.choices[0]}»`;
    return { summary: `Использовать ${name} для ${system}?` };
  }
  const stores = [...config.taskStores, ...config.codeStores].filter(store => store.enabled !== false);
  const origins = { 'проектный файл': 'из настроек этой копии', 'файл клиента': 'из вашего профиля GigaCode' };
  const options = item.choices.map(server => {
    const titles = stores.filter(store => (config.mcpNames[store.mcpServer]?.server || store.mcpServer) === server)
      .flatMap(store => [store.displayName, ...(Array.isArray(store.projects) ? store.projects : [])])
      .filter(title => typeof title === 'string').map(title => title.trim())
      .filter(title => title && !/^TODO/i.test(title) && !item.choices.includes(title));
    const origin = origins[item.candidates.find(candidate => candidate.server === server)?.level];
    return { server, label: [...new Set(titles)].join(', ') || origin };
  });
  // Совпавший источник не отличает две учётные записи в одном профиле.
  const labels = new Set(options.map(option => option.label));
  if (labels.size !== options.length || labels.has(undefined)) {
    for (const option of options) option.label = option.server;
  }
  return { choiceOptions: options, summary: `Какое подключение к ${system} использовать?\n` +
    options.map(option => '• ' + option.label).join('\n') };
}

// Замечаем обычные правки и замену файлов, не загружая всё содержимое каталога повторно.
function fileVersion(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

// Только перед удалением. Слои и параметры шагов берём из штатного разбора.
// Параметр mailServer применяется действиями вне карты хранилищ задач и кода.
function processUse(cwd, section, inputs) {
  function track(name) {
    const file = inside(cwd, name);
    inputs.set(file, fileVersion(file));
    return file;
  }
  const dir = track('processes');
  if (!fs.existsSync(dir)) return null;
  const { NAME, processModel } = require('../entities/process-model');
  const { action, declaredParams, stepParams, childParams } = require('../entities/process-dependencies');
  const { file, legacyFile } = require('./process-settings');
  const defaults = new Map();
  function useOf(name) {
    const model = processModel(fs.readFileSync(track(`processes/${name}/PROCESS.md`), 'utf8'));
    if (model.errors.length) return 'invalid-process';
    const levels = model.data.requires?.config || [];
    for (const level of levels) {
      track(file(level, name));
      track(legacyFile(level, name));
    }
    // Штатный план учитывает неполный набор уровней и выбор хранилища родителем.
    if (levels.includes('team') !== levels.includes('my') || model.steps.some(step => step.kind === 'process')) {
      const plan = resolveProcess(cwd, name);
      if (plan.connections.some(row => row.mcpServer === section)) return 'process-reference';
      if (!plan.ready) return 'incomplete-plan';
    }
    const params = declaredParams(cwd, name, model);
    for (const step of model.steps) {
      if (step.kind === 'process') {
        // Произвольный параметр подпроцесса может стать прямым именем сервера.
        const inherited = childParams(cwd, model, step, params);
        if (Object.values(inherited).includes(section)) return 'process-reference';
        continue;
      }
      if (step.kind !== 'action') continue;
      if (!defaults.has(step.ref)) {
        track(`actions/${step.ref}/ACTION.md`);
        defaults.set(step.ref, action(cwd, step.ref).defaults);
      }
      const values = stepParams(params, step, {}, {}, defaults.get(step.ref));
      if ([values.taskStoreMcpServer, values.codeStoreMcpServer, values.mailServer].includes(section)) return 'process-reference';
    }
    return null;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!NAME.test(entry.name) || !entry.isDirectory()) continue;
    let reason;
    try { reason = useOf(entry.name); }
    catch { reason = 'unreadable-definition'; }
    if (reason) return { process: entry.name, reason };
  }
  return null;
}

class SetupError extends Error {
  constructor(issue, message) {
    super(message);
    this.issue = issue;
  }
}

async function apply(cwd, options, survey) {
  const result = { service: options.service, dataAccess: 'not-checked', bindingWritten: null, removedSections: [], choices: [] };
  try {
    return configure(workspaceRoot(cwd), options, survey, result);
  } catch (error) {
    // Даже при сбое после записи агенту нужны факты для безопасного продолжения.
    const known = error instanceof GitReadError || error instanceof SetupError;
    const reason = known ? error.issue : error instanceof SyntaxError ? 'invalid-json' :
      error.code === 'EBUSY' ? 'setup-busy' : 'setup-failed';
    return { ...result, ok: false, nextAction: 'check-setup', reason, server: null,
      operation: error instanceof GitReadError ? error.operation : result.operation || 'access-apply',
      summary: known ? error.message : 'Не удалось завершить настройку подключения.' };
  }
}

function configure(cwd, { service, select, listFile, cli }, survey, result) {
  if (currentBranch(cwd) !== 'my') throw new SetupError('outside-personal', 'Настройка подключений выполняется в личной ветке my.');
  const personal = inside(cwd, FILES.my);
  if (!fs.existsSync(personal)) throw new SetupError('personal-config-missing', 'Сначала завершите настройку личного профиля.');
  const release = lock(path.dirname(personal), true, '.access.lock');
  try {
    const processInputs = new Map();
    const read = name => {
      const file = inside(cwd, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };
    const texts = new Map([...Object.values(FILES), SETTINGS_FILE].map(name => [name, read(name)]));
    const initial = loadConfig(cwd);
    if (!Object.hasOwn(initial.mcpServersAlias, service)) throw new SetupError('unknown-service', 'Алиас отсутствует в справочнике.');
    const project = clientSettings.endpoints(inside(cwd, SETTINGS_FILE));
    if (!project.readable) throw new SetupError('invalid-settings', clientSettings.PROJECT_ERROR);
    const profile = clientSettings.endpoints();
    const live = listFile ? null : clientCli.list(cwd, { cli });
    if (live && !live.ok) {
      return { ...result, server: null, decision: 'проверить статус клиента', nextAction: 'check-client',
        listSource: live.source || null, listReason: live.reason,
        summary: `Не удалось получить список серверов клиента: ${clientCli.REASONS[live.reason] || live.reason}` +
          (live.source ? ` (интерфейс взят из «${live.source}»)` : '') +
          // На другой машине интерфейс может лежать в непривычном месте: назвать то, что уже не
          // подошло, дешевле, чем оставлять человеку угадывать.
          (live.skipped && live.skipped.length ? ` Не подошли варианты: ${[...new Set(live.skipped)].join(', ')}.` : '') +
          '. Привязка не выполнена, настройки остались прежними.' };
    }
    const listing = { file: listFile || 'живой ответ клиента',
      ...mcpList.parse(live ? live.output : fs.readFileSync(path.resolve(cwd, listFile), 'utf8')) };
    result.listSource = live ? 'live' : 'saved';
    if (!listing.servers.length) return { ...result, nextAction: 'check-client', listReason: 'unrecognized-list',
      summary: 'Не удалось распознать список серверов клиента.' };
    const client = clientServers.inventory(cwd, { profile });
    const changed = () => new SetupError('settings-changed', 'Настройки изменились во время сверки.');
    function unchanged() {
      if (currentBranch(cwd) !== 'my') throw changed();
      for (const [file, before] of processInputs) if (!isDeepStrictEqual(fileVersion(file), before)) throw changed();
      for (const [name, text] of texts) if (read(name) !== text) throw changed();
      const now = clientServers.inventory(cwd);
      if (profile.revision !== now.revision || profile.missing !== now.missing ||
          client.approvals.readable !== now.approvals.readable ||
          !isDeepStrictEqual(client.approvals.records?.[client.key], now.approvals.records?.[now.key])) throw changed();
    }
    const inspect = config => survey(cwd, { service, client, config, settings: project,
      liveList: live && listing, savedList: !live && listing }).services.find(row => row.service === service);
    const item = inspect(initial);
    const system = item.displayName && item.displayName !== item.service ? `«${item.displayName}»` : 'системе';
    require('./access-edits').remember(cwd, item);
    result.decision = item.decision;
    result.configuredServer = item.server;
    result.evidence = item.evidence;
    const choosing = item.decision === 'вопрос человеку' || item.decision === 'перепривязка: подтвердить замену';
    if (choosing) result.choices = item.choices;
    // Агент отвечает за смысл ответа. Здесь проверяем имя по текущим настройкам.
    const selected = choosing ? item.choices.includes(select)
      : select === item.target || (item.binding && item.declared && item.server === select);
    if (select && !selected) {
      // Повтор без --select мог бы автоматически выбрать единственный оставшийся вариант.
      if (item.target) result.choices = [item.target];
      const prompt = result.choices.length ? choicePrompt(initial, item, system)
        : { summary: 'Вариант больше недоступен. Настройки не изменены.' };
      return { ...result, ...prompt, decision: 'выбор устарел', nextAction: 'refresh' };
    }
    if (item.decision === 'проверить статус клиента') {
      return { ...result, nextAction: 'check-client', listReason: 'inconsistent-entry',
        summary: 'Не удалось однозначно сверить состояние подключения с настройками.' };
    }
    if (choosing && !select) {
      return { ...result, ok: true, nextAction: 'ask-user', endTurn: true, awaitingUserChoice: true,
        ...choicePrompt(initial, item, system) };
    }
    const target = choosing ? select : item.target;
    const failed = target && item.candidates.some(row => row.server === target && row.state === 'failed');
    if (!live && target && (!select || failed)) {
      return { ...result, nextAction: 'check-client', listReason: 'saved-list', server: null,
        summary: 'Снимок не подтверждает текущий запуск. Настройки не изменены.' };
    }
    if (failed) {
      return { ...result, nextAction: 'check-client', listReason: 'selected-failed',
        summary: 'Выбранное подключение сейчас недоступно. Настройки сохранены без изменений.' };
    }
    const unavailable = !target && !item.declared && !(live && item.inSession);
    if (!profile.readable && !profile.missing && (target || item.replacedDelivery || item.approvalNeeded || unavailable)) {
      throw new SetupError('unknown-profile', 'Не удалось проверить настройки клиента.');
    }
    if (unavailable) {
      return { ...result, ok: true, nextAction: 'unavailable', endTurn: true, server: null,
        decision: 'подключение недоступно', diagnostic: { server: item.server, evidence: item.evidence },
        summary: `Подключение к ${system} не объявлено ни в настройках этой копии, ни в настройках клиента.` };
    }
    let effective = item;
    if (target) {
      const config = JSON.parse(texts.get(FILES.my));
      // Явное имя поставки тоже сохраняем. Иначе командная привязка получит приоритет.
      config.mcpNames = { ...config.mcpNames, [service]: target };
      const next = JSON.stringify(config, null, 2) + '\n';
      unchanged();
      result.operation = 'write-binding';
      atomic(personal, next);
      result.bindingWritten = target;
      result.configuredServer = null;
      result.bindingFile = FILES.my;
      texts.set(FILES.my, next);
      result.operation = 'verify-binding';
      unchanged();
      effective = inspect();
      if (effective?.server !== target) throw new SetupError('settings-changed', 'Не удалось подтвердить записанную привязку.');
      result.configuredServer = target;
      result.decision = 'привязка сохранена';
      result.choices = [];
      delete result.operation;
    } else if (item.approvalNeeded || live && item.inSession) {
      // Даже без записи нельзя запрашивать согласие или читать данные по устаревшей сверке.
      unchanged();
    }
    result.approval = effective.approval;
    result.approvalNeeded = effective.approvalNeeded;
    result.server = live && effective.inSession ? effective.server : null;
    if (effective.approval === 'rejected') return { ...result, nextAction: 'approval-rejected', server: null,
      summary: `Запуск подключения к ${system} отклонён в GigaCode.` };
    if (effective.approvalNeeded) return { ...result, nextAction: 'request-approval',
      summary: `Для подключения к ${system} требуется согласие на запуск.` };
    if (effective.approvalNeeded === undefined) return { ...result, nextAction: 'check-client',
      listReason: 'unknown-approval', summary: 'Не удалось определить состояние подтверждения в GigaCode.' };
    result.nextAction = 'finish-setup';
    result.summary = result.server ? `Подключение к ${system} ${target ? 'настроено' : 'уже настроено'}.`
      : `Для ${system} ${effective.binding ? 'сохранена привязка' : 'остаётся сервер поставки'}. Запуск пока не подтверждён.`;
    if (choosing && target) {
      const label = choicePrompt(initial, item, system).choiceOptions?.find(option => option.server === target)?.label;
      if (label) result.summary += ` Выбрано «${label}».`;
    }
    const section = effective.replacedDelivery?.section;
    if (!section) return result;
    // Проверяем прямые ссылки до создания копии. Изменения в прочитанных
    // определениях и настройках за время записи и ожидания Git заметит unchanged.
    result.operation = 'check-section';
    let retained;
    try { retained = processUse(cwd, section, processInputs); }
    catch { retained = { reason: 'unreadable-catalog' }; }
    if (retained) {
      delete result.operation;
      result.cleanup = retained;
      const used = retained.reason === 'process-reference';
      result.cleanupSkipped = used ? 'process-reference' : 'process-unknown';
      result.summary += used ? ' Проектная секция нужна процессу.'
        : ' Не удалось проверить обращения процесса. Проектная секция сохранена.';
      return result;
    }
    result.operation = 'backup-section';
    const settings = JSON.parse(texts.get(SETTINGS_FILE));
    const backup = '.gigacode/state/settings-removed-' + randomUUID() + '.json';
    const backupFile = inside(cwd, backup);
    fs.mkdirSync(path.dirname(backupFile), { recursive: true, mode: 0o700 });
    atomic(backupFile, { mcpServers: { [section]: settings.mcpServers[section] } });
    result.backup = backup;
    result.operation = 'remove-section';
    unchanged();
    delete settings.mcpServers[section];
    atomic(inside(cwd, SETTINGS_FILE), settings);
    result.removedSections.push(section);
    delete result.operation;
    result.summary += ' Неиспользуемое проектное подключение удалено. Резервная копия сохранена.';
    return result;
  } finally { release(); }
}

module.exports = { apply };
