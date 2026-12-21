'use strict';

const fs = require('node:fs');
const path = require('node:path');
const clientCli = require('../integrations/client-cli');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { inside } = require('../core/safe-path');
const { atomic, lock } = require('../runtime/run-storage');
const { SETTINGS_FILE } = require('./gigacode-settings');
const { loadConfig } = require('./config');
const { workspaceRoot, currentBranch, GitReadError } = require('../git/read');
const mcpList = require('../integrations/mcp-list');
const clientSettings = require('../integrations/client-settings');

function choicePrompt(cwd, item, system) {
  if (item.choices.length === 1) {
    if (item.choices[0] === item.defaultServer) {
      return { summary: `Личное подключение к ${system} сейчас недоступно. Переключиться на рабочее проектное подключение?` };
    }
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

async function configure(cwd, { service, select, cli, init, listFile }, survey, result) {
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
    const profile = clientSettings.endpoints();
    function unchanged() {
      if (currentBranch(cwd) !== 'my' || inputs.some(name => texts.get(name) !== read(name)) ||
          !isDeepStrictEqual(profile, clientSettings.endpoints())) {
        throw new SetupError('settings-changed', 'Настройки изменились во время сверки.');
      }
    }
    // Сначала сохраняем привязки. Прерванную очистку можно закончить повторным вызовом.
    function saveBindings(bindings, defaultServer) {
      unchanged();
      if (!Object.keys(bindings).length) return;
      const config = JSON.parse(texts.get('config/my/config.json'));
      config.mcpNames = { ...config.mcpNames, ...bindings };
      if (defaultServer && bindings[service] === defaultServer) {
        // Без личной записи командная привязка имеет приоритет перед defaultServer.
        const team = config.teamId !== null && texts.get('config/team/config.json');
        const inherited = team && JSON.parse(team).mcpNames?.[service];
        if (!inherited || inherited === defaultServer) delete config.mcpNames[service];
      }
      const next = JSON.stringify(config, null, 2) + '\n';
      atomic(personal, next);
      texts.set('config/my/config.json', next);
      result.bindingFile = 'config/my/config.json';
      if (!init) result.bindingWritten = config.mcpNames[service] ?? null;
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
    const live = listFile ? null : clientCli.list(cwd, { cli });
    if (live && !live.ok) {
      return { ...result, server: null, decision: 'проверить статус клиента', nextAction: 'check-client',
        listSource: live.source || null, listReason: live.reason,
        summary: 'Не удалось получить список серверов клиента. Причина — ' +
          (clientCli.REASONS[live.reason] || live.reason) + '. Настройки остались прежними.' };
    }
    const listing = { file: listFile || 'живой ответ клиента',
      ...mcpList.parse(live ? live.output : fs.readFileSync(path.resolve(cwd, listFile), 'utf8')) };
    function checkClient(listReason = 'unrecognized-list') {
      const message = {
        'conflicting-addresses': 'Для одного MCP-сервера указаны разные адреса. Проверьте адрес подключения.',
        'unknown-server-status': 'Не удалось однозначно определить статус MCP-сервера. Уточните его состояние в GigaCode.',
        'unrecognized-list': 'Не удалось распознать список серверов.'
      }[listReason];
      return { ...result, server: null, nextAction: 'check-client', decision: 'проверить статус клиента',
        listReason, summary: message + ' Настройки остались прежними.' };
    }
    // Успешный пустой ответ допускает настройку по профилю до запуска серверов.
    if (!listing.servers.length && (!init || listing.unknown.length)) {
      return checkClient(listing.uncertain.some(row => row.named) ? 'unknown-server-status' : 'unrecognized-list');
    }
    const inspect = () => survey(cwd, { liveList: live ? listing : null, savedList: live ? null : listing,
      service, profile, init }, 'my');
    const inventory = inspect();
    if (inventory.settingsNote) throw new SetupError('invalid-json', 'Не удалось прочитать настройки проекта.');
    if (init) {
      require('./access-edits').remember(cwd, ...inventory.services);
      if (!inventory.clientSettings.readable) return { ...result, nextAction: 'check-profile', clientSettings: inventory.clientSettings };
      const blocked = inventory.services.find(item => item.decision === 'проверить статус клиента');
      if (blocked) return checkClient(blocked.listReason);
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
      result.services = inventory.services.map(({ service, decision, server, inSession, source, candidates }) => {
        const target = result.bindingsWritten[service];
        return { service, decision, server: target || server,
          inSession: target ? candidates.some(item => item.server === target && item.inSession) : inSession,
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
    result.evidence = item.evidence;
    result.approval = item.approval;
    result.listSource = live ? live.source : 'snapshot';
    result.server = item.inSession ? item.server : null;
    if (item.unresolvedServers.length) {
      return { ...result, server: null, nextAction: 'check-profile',
        diagnostic: { profileReadable: inventory.clientSettings.readable,
          matchingServers: item.choices, unresolvedServers: item.unresolvedServers },
        clientSettings: inventory.clientSettings, summary: 'Недостаточно данных, чтобы однозначно определить подключение.' };
    }
    function requestApproval() {
      return { ...result, decision: 'ожидает подтверждения', nextAction: 'request-approval', approvalNeeded: true,
        diagnostic: { server: result.configuredServer, serverState: 'pending-approval' },
        summary: `GigaCode ожидает подтверждения подключения к ${system}.` +
          (result.backup ? ` Резервная копия удалённой секции — ${result.backup}.` : '') };
    }
    if (item.decision === 'ожидает подтверждения' && !item.replacedDelivery) return requestApproval();
    if (item.decision === 'проверить статус клиента') return checkClient(item.listReason);
    if (item.decision === 'проверить подключение' || (!item.declared && !item.inSession && !item.choices.length)) {
      const local = await require('../integrations/local-mcp-check').check(cwd, { listing, cli });
      const entry = local.servers.find(row => row.name === item.server);
      result.decision = 'подключение недоступно';
      result.userAction = null;
      result.diagnostic = {
        server: item.server, serverState: listing.servers.find(row => row.name === item.server)?.state || 'unknown',
        configuration: entry?.status || 'unknown', reason: entry?.reason || null
      };
      result.summary = !item.declared && !item.inSession
        ? `Подключение к ${system} не объявлено ни в настройках этой копии, ни в настройках клиента. Настройки остались прежними.`
        : result.diagnostic.serverState === 'failed'
        ? `Подключение к ${system} сейчас недоступно. Ваши настройки остались прежними.`
        : 'GigaCode ответил, но не подтвердил подключение сервера. Настройки сохранены без изменений.';
      return { ok: true, nextAction: 'unavailable', endTurn: true,
        instruction: 'Проверка завершена. Ответь человеку сообщением из summary; дальнейшая диагностика нужна только по новому поручению.',
        ...result };
    }
    const choosing = item.decision === 'вопрос человеку' || item.decision === 'перепривязка: подтвердить замену';
    if (choosing) result.choices = item.choices;
    // Ответ человека получает агент. Здесь проверяем допустимость --select даже без журнала.
    const selected = choosing ? item.choices.includes(select)
      : select === item.target || (item.binding && item.bindingKnown && item.server === select);
    if (select && !selected) {
      return { ...result, decision: 'выбор устарел', nextAction: 'refresh' };
    }
    if (choosing && !select) {
      return { ok: true, nextAction: 'ask-user', endTurn: true,
        instruction: 'Передай человеку вопрос из summary и дождись однозначного выбора. Имена серверов в choices служат только для выполнения команды.',
        ...choicePrompt(cwd, item, system),
        ...result, awaitingUserChoice: true };
    }
    result.nextAction = 'finish-setup';
    const target = choosing ? select : item.target;
    const selectedLabel = choosing && choicePrompt(cwd, item, system).choiceOptions?.find(option => option.server === target)?.label;
    if (target) saveBindings({ [service]: target }, item.defaultServer);
    let effective = item;
    if (target || item.replacedDelivery) {
      unchanged();
      effective = inspect().services.find(row => row.service === service);
      if (effective?.server !== (target || item.server)) throw new SetupError('settings-changed', 'Привязка не сохранилась.');
      result.configuredServer = effective.server;
      result.server = effective.inSession ? effective.server : null;
      result.approval = effective.approval;
      result.choices = [];
    }
    if (effective.decision === 'ожидает подтверждения') {
      // До запроса согласия оставляем в проекте только нужные секции.
      if (effective.replacedDelivery) removeSections([effective.replacedDelivery.section]);
      return requestApproval();
    }
    if (effective.approval !== 'unreadable' || effective.inSession) {
      result.approvalNeeded = !effective.inSession && ['no-record', 'rejected'].includes(effective.approval);
    }
    if (target && target === item.defaultServer) {
      result.decision = 'выбран сервер поставки';
      result.summary = `Для ${system} выбрано проектное подключение.`;
      return result;
    }
    if (target) {
      result.decision = 'привязка сохранена';
      result.summary = selectedLabel ? `Подключение к ${system} настроено. Выбрано «${selectedLabel}».` :
        `Подключение к ${system} настроено.`;
    } else {
      result.summary = item.inSession ? `Подключение к ${system} уже настроено.`
        : item.binding ? `Привязка к ${system} сохранена. Запуск сервера пока не подтверждён.`
        : `Для ${system} остаётся сервер поставки. Запуск пока не подтверждён.`;
      if (!item.replacedDelivery) return result;
    }
    const section = effective.replacedDelivery?.section;
    if (!section) {
      if (!effective.inSession) result.summary += ' Запуск выбранного сервера пока не подтверждён.';
      return result;
    }
    removeSections([section]);
    if (!result.bindingWritten) result.summary = `Прежнее подключение к ${system} сохранено.`;
    result.summary += ` Секция поставки ${section} удалена. Резервная копия — ${result.backup}.`;
    if (!effective.inSession) result.summary += ' Подключение ещё не подтверждено. При необходимости восстановите секцию из резервной копии.';
    return result;
  } finally { release(); }
}

module.exports = { apply };
