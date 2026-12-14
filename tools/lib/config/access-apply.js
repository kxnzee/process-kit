'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { inside } = require('../core/safe-path');
const { atomic, lock } = require('../runtime/run-storage');
const { SETTINGS_FILE } = require('./gigacode-settings');
const { loadConfig } = require('./config');
const { workspaceRoot, currentBranch, GitReadError } = require('../git/read');
const mcpList = require('../integrations/mcp-list');
const clientSettings = require('../integrations/client-settings');

function currentList(cwd, cli) {
  const options = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  try {
    const output = cli ? execFileSync(process.execPath, [path.resolve(cwd, cli), 'mcp', 'list'], options)
      : process.platform === 'win32' ? execFileSync('cmd.exe', ['/d', '/c', 'gigacode mcp list'], options)
      : execFileSync('gigacode', ['mcp', 'list'], options);
    const parsed = mcpList.parse(output);
    return parsed.servers.length ? parsed : null;
  } catch { return null; }
}

function choicePrompt(cwd, item, system) {
  if (item.choices.length === 1) {
    return { summary: `Прежнее подключение к ${system} сейчас недоступно. Перейти на доступное подключение?` };
  }
  const config = loadConfig(cwd);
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
  if (options.every(option => option.label) && new Set(options.map(option => option.label)).size === options.length) {
    return { choiceOptions: options, summary: `Какое подключение к ${system} использовать?\n` +
      options.map(option => '• ' + option.label).join('\n') };
  }
  const question = item.service.startsWith('jira-') ? 'Для какого проекта вам нужна Jira?' : 'Для какой задачи вам нужно подключение?';
  return { summary: `Доступно несколько подключений к ${system}. По настройкам не видно, какое вам подходит. ${question}` };
}

class SetupError extends Error {
  constructor(issue, message) {
    super(message);
    this.issue = issue;
  }
}

async function apply(cwd, options, survey) {
  const result = options.init
    ? { dataAccess: 'not-checked', bindingsWritten: {}, removedSections: [] }
    : { service: options.service, dataAccess: 'not-checked', bindingWritten: null, removedSections: [], choices: [] };
  try {
    return await configure(workspaceRoot(cwd), options, survey, result);
  } catch (error) {
    // Возвращаем фактические записи даже при сбое между привязкой и очисткой.
    // Не выдаём промежуточный finish-setup или текст системной ошибки за итог.
    const known = error instanceof GitReadError || error instanceof SetupError;
    const reason = known ? error.issue : error instanceof SyntaxError ? 'invalid-json' :
      ['EACCES', 'EPERM'].includes(error.code) ? 'access-denied' : 'setup-failed';
    return {
      ok: false, nextAction: 'check-setup', reason, operation: error instanceof GitReadError ? error.operation : 'access-apply',
      service: result.service, dataAccess: result.dataAccess, server: null, choices: [],
      bindingWritten: result.bindingWritten, bindingsWritten: result.bindingsWritten, bindingFile: result.bindingFile,
      removedSections: result.removedSections, backup: result.backup,
      summary: known ? error.message : 'Не удалось завершить настройку подключения.'
    };
  }
}

async function configure(cwd, { service, select, cli, init }, survey, result) {
  if (currentBranch(cwd) !== 'my') throw new SetupError('outside-personal', 'Сейчас открыта другая копия. Личные подключения можно настроить только в своей копии.');
  const personal = inside(cwd, 'config/my/config.json');
  if (!fs.existsSync(personal)) throw new SetupError('personal-config-missing', 'Настройка личного профиля не завершена.');
  let release;
  try { release = lock(path.dirname(personal), true, '.access.lock'); }
  catch (error) {
    if (error.code === 'EBUSY') throw new SetupError('setup-busy', 'Настройка подключений уже выполняется.');
    throw error;
  }
  try {
    const inputs = ['config/master/config.json', 'config/team/config.json', 'config/my/config.json', SETTINGS_FILE];
    const read = name => {
      const file = inside(cwd, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };
    const texts = new Map(inputs.map(name => [name, read(name)]));
    const initProfile = init ? clientSettings.endpoints() : null;
    function unchanged() {
      if (currentBranch(cwd) !== 'my' || inputs.some(name => texts.get(name) !== read(name)) ||
          (initProfile && !isDeepStrictEqual(initProfile, clientSettings.endpoints()))) {
        throw new SetupError('settings-changed', 'Настройки изменились во время сверки.');
      }
    }
    // Сначала сохраняем привязки. Прерванную очистку можно закончить повторным вызовом.
    function saveBindings(bindings) {
      unchanged();
      if (!Object.keys(bindings).length) return;
      const config = JSON.parse(texts.get('config/my/config.json'));
      config.mcpNames = { ...config.mcpNames, ...bindings };
      const next = JSON.stringify(config, null, 2) + '\n';
      atomic(personal, next);
      texts.set('config/my/config.json', next);
      result.bindingFile = 'config/my/config.json';
    }
    function removeSections(sections) {
      const settings = JSON.parse(texts.get(SETTINGS_FILE));
      const backup = '.gigacode/state/settings-removed-' + randomUUID() + '.json';
      const backupFile = inside(cwd, backup);
      fs.mkdirSync(path.dirname(backupFile), { recursive: true, mode: 0o700 });
      atomic(backupFile, { mcpServers: Object.fromEntries(sections.map(name => [name, settings.mcpServers[name]])) });
      result.backup = backup;
      for (const name of sections) delete settings.mcpServers[name];
      unchanged();
      atomic(inside(cwd, SETTINGS_FILE), settings);
      result.removedSections = sections;
    }
    const liveList = currentList(cwd, cli);
    if (!liveList) return { ...result, server: null, nextAction: 'check-client', decision: 'проверить статус клиента' };
    const inspect = () => survey(cwd, { liveList, service, initProfile }, 'my');
    const inventory = inspect();
    if (init) {
      require('./access-edits').remember(cwd, ...inventory.services);
      if (inventory.settingsNote) throw new SetupError('invalid-json', 'Не удалось прочитать настройки проекта.');
      if (!inventory.clientSettings.readable) return { ...result, nextAction: 'check-profile', clientSettings: inventory.clientSettings };
      const automatic = inventory.services.filter(item => item.decision === 'автопривязка');
      const bindings = Object.fromEntries(automatic.map(item => [item.service, item.target]));
      saveBindings(bindings);
      result.bindingsWritten = bindings;
      // Сверка уже исключила секции, нужные другим алиасам и прямым ссылкам.
      // Перед очисткой проверяем фактические привязки без нового запроса к клиенту.
      if (inventory.displacedSections.length) {
        if (automatic.length) unchanged();
        const { mcpNames } = loadConfig(cwd);
        const sections = new Set();
        for (const { service, server, section } of inventory.displacedSections) {
          if (mcpNames[service]?.server !== server) throw new SetupError('settings-changed', 'Привязка не сохранилась.');
          sections.add(section);
        }
        removeSections([...sections]);
      }
      result.services = inventory.services.map(({ service, decision, server, inSession, source }) => {
        const target = result.bindingsWritten[service];
        return { service, decision, server: target || server, inSession: Boolean(target) || inSession,
          source: target ? 'my/mcpNames' : source };
      });
      return { ...result, nextAction: 'finish-setup' };
    }
    const item = inventory.services.find(row => row.service === service);
    if (!item) throw new SetupError('unknown-service', 'Системы нет в справочнике подключений.');
    const system = item.displayName && item.displayName !== item.service ? `«${item.displayName}»` : 'системе';
    require('./access-edits').remember(cwd, item);
    result.decision = item.decision;
    result.configuredServer = item.server;
    result.server = item.inSession ? item.server : null;
    if (item.unresolvedServers.length) {
      return { ...result, nextAction: 'check-profile',
        diagnostic: { profileReadable: inventory.clientSettings.readable,
          matchingServers: item.choices, unresolvedServers: item.unresolvedServers },
        clientSettings: inventory.clientSettings, summary: 'Недостаточно данных, чтобы однозначно определить подключение.' };
    }
    if (item.decision === 'ожидает подтверждения') {
      return { ...result, nextAction: 'request-approval', approvalNeeded: true, diagnostic: { server: item.server, serverState: 'pending-approval' },
        summary: `GigaCode ожидает подтверждения подключения к ${system}.` };
    }
    if (item.decision === 'проверить статус клиента') return { ...result, nextAction: 'check-client' };
    if (item.decision === 'проверить подключение') {
      const local = await require('../integrations/local-mcp-check').check(cwd, { probe: false });
      const entry = local.servers.find(row => row.name === item.server);
      result.decision = 'подключение недоступно';
      result.userAction = null;
      result.diagnostic = {
        server: item.server, serverState: liveList.servers.find(row => row.name === item.server)?.state || 'unknown',
        configuration: entry?.status || 'unknown', reason: entry?.reason || null
      };
      result.summary = result.diagnostic.serverState === 'failed'
        ? `Подключение к ${system} сейчас недоступно. Ваши настройки остались прежними.`
        : 'GigaCode ответил, но не подтвердил подключение сервера. Настройки сохранены без изменений.';
      return { ok: true, nextAction: 'unavailable', endTurn: true,
        instruction: 'Проверка завершена. Ответь человеку сообщением из summary; дальнейшая диагностика нужна только по новому поручению.',
        ...result };
    }
    const choosing = item.decision === 'вопрос человеку' || item.decision === 'перепривязка: подтвердить замену';
    if (choosing) result.choices = item.choices;
    // Ответ человека получает агент. Здесь проверяем допустимость --select даже без журнала.
    // ADR-0008: docs/adr/0008-responsibility-boundaries.md#выбор-подключения
    if (select && !(choosing && item.choices.includes(select)) &&
        select !== item.target && !(item.inSession && item.server === select)) {
      return { ...result, decision: 'выбор устарел', nextAction: 'refresh' };
    }
    if (choosing && !select) {
      return { ok: true, nextAction: 'ask-user', endTurn: true,
        instruction: 'Передай человеку вопрос из summary и дождись однозначного выбора. Имена серверов в choices служат только для выполнения команды.',
        ...choicePrompt(cwd, item, system),
        ...result, awaitingUserChoice: true };
    }
    result.nextAction = item.inSession || item.target || select ? 'finish-setup' : 'unavailable';
    if (result.nextAction === 'finish-setup') result.approvalNeeded = false;
    const target = choosing ? select : item.target;
    if (target) {
      const selectedLabel = choosing && choicePrompt(cwd, item, system).choiceOptions?.find(option => option.server === target)?.label;
      saveBindings({ [service]: target });
      result.bindingWritten = target;
      result.configuredServer = target;
      result.server = target;
      result.decision = 'привязка сохранена';
      result.choices = [];
      result.summary = selectedLabel ? `Подключение к ${system} настроено. Выбрано «${selectedLabel}».` :
        `Подключение к ${system} настроено.`;
    }
    if (!target && !item.replacedDelivery) {
      if (item.inSession) result.summary = `Подключение к ${system} уже настроено.`;
      return result;
    }
    unchanged();
    const effective = inspect().services.find(row => row.service === service);
    const section = effective.replacedDelivery?.section;
    if (!section || !effective.inSession || effective.server !== result.server) return result;
    removeSections([section]);
    if (!result.bindingWritten) result.summary = `Прежнее подключение к ${system} сохранено.`;
    return result;
  } finally { release(); }
}

module.exports = { apply };
