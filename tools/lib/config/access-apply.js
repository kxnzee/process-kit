'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { inside } = require('../core/safe-path');
const { atomic, lock } = require('../runtime/run-storage');
const { SETTINGS_FILE } = require('./gigacode-settings');
const { loadConfig } = require('./config');
const mcpList = require('../integrations/mcp-list');
const clientCli = require('../integrations/client-cli');

// Поднятие серверов подтверждает живой ответ клиента (`mcp list`), имена и точки доступа берутся из
// сохранённых настроек копии и профиля. Сохранённый снимок ответа (--list) остаётся обходным путём
// для контура GigaCode Desktop, где подъём клиента перезаливает сессию. Сам интерфейс ищется по месту
// установки (integrations/client-cli.js): имя из PATH может вести к сборке, которая поднимает рабочий
// стол вместо командного режима.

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

async function apply(cwd, { service, select, listFile, cli }, survey) {
  const result = { service, dataAccess: 'not-checked', bindingWritten: null, removedSections: [], choices: [] };
  const branch = () => execFileSync('git', ['symbolic-ref', '--short', 'HEAD'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (branch() !== 'my') throw new Error('Настройка подключений выполняется в личной ветке my');
  const personal = inside(cwd, 'config/my/config.json');
  if (!fs.existsSync(personal)) throw new Error('Сначала завершите настройку личного профиля');
  const release = lock(path.dirname(personal), true, '.access.lock');
  try {
    const inputs = ['config/master/config.json', 'config/team/config.json', 'config/my/config.json', SETTINGS_FILE];
    const read = name => {
      const file = inside(cwd, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };
    const texts = new Map(inputs.map(name => [name, read(name)]));
    function unchanged() {
      if (branch() !== 'my' || inputs.some(name => texts.get(name) !== read(name))) {
        throw new Error('Настройки изменились во время сверки. Повторите access apply');
      }
    }
    // Живой ответ клиента — основное подтверждение подъёма; снимок файла перебивает его там, где
    // интерфейс поднимать нельзя. Отказ живого списка различим: неотвечавший интерфейс отличается от
    // неустановленного, и оба отличаются от «поднятых серверов нет».
    const snapshot = listFile ? { file: listFile } : null;
    const live = snapshot ? null : clientCli.list(cwd, { cli });
    if (!snapshot && !live.ok) {
      return { ...result, server: null, decision: 'проверить статус клиента', nextAction: 'check-client',
        listSource: live.source || null, listReason: live.reason,
        summary: `Не удалось получить список серверов клиента: ${clientCli.REASONS[live.reason] || live.reason}` +
          (live.source ? ` (интерфейс взят из «${live.source}»)` : '') +
          // На другой машине интерфейс может лежать в непривычном месте: назвать то, что уже не
          // подошло, дешевле, чем оставлять человеку угадывать.
          (live.skipped && live.skipped.length ? ` Не подошли варианты: ${[...new Set(live.skipped)].join(', ')}.` : '') +
          '. Привязка не выполнена, настройки остались прежними.' };
    }
    const listing = snapshot ? null : { file: 'живой ответ клиента', ...mcpList.parse(live.output) };
    const inspect = () => survey(cwd, snapshot ? { listFile: listFile, service } : { liveList: listing, service });
    const inventory = inspect();
    const item = inventory.services.find(row => row.service === service);
    if (!item) throw new Error('Алиас отсутствует в справочнике');
    const system = item.displayName && item.displayName !== item.service ? `«${item.displayName}»` : 'системе';
    require('./access-edits').remember(cwd, item);
    result.decision = item.decision;
    result.configuredServer = item.server;
    result.evidence = item.evidence;
    result.approval = item.approval;
    // Поднятым сервер считается только по ответу клиента: настройки подъёма не доказывают.
    result.server = item.inSession ? item.server : null;
    // Сопоставление здесь пропускается только в сверке: привязка всегда держит ответ клиента — живой
    // или снимок, — поэтому «сверяли было не с чем» в этом пути невозможна.
    // Эффективное имя не объявлено ни в одной настройке и не поднято: план прогона выдал бы вызов
    // несуществующего сервера, поэтому привязка здесь не пишется, а называется причина. Совпадение,
    // для которого есть чем заменить такую привязку, идёт своим путём: сверка уже предложила выбор.
    if (!item.declared && !item.inSession && !item.choices.length) {
      const local = await require('../integrations/local-mcp-check').check(cwd, { probe: false, cli });
      const entry = local.servers.find(row => row.name === item.server);
      result.decision = 'подключение недоступно';
      result.userAction = null;
      result.diagnostic = { server: item.server, evidence: item.evidence, configuration: entry?.status || 'unknown',
        reason: entry?.reason || null };
      result.summary = item.server
        ? `Подключение к ${system} не объявлено ни в настройках этой копии, ни в настройках клиента` +
          (entry?.reason === 'server-files' ? ': не распакованы файлы сервера поставки' : '') +
          '. Ваши настройки остались прежними.'
        : `Для ${system} нет ни привязки, ни сервера поставки в этой копии. Настройки остались прежними.`;
      return { ok: true, nextAction: 'unavailable', endTurn: true,
        instruction: 'Проверка завершена. Ответь человеку сообщением из summary; дальнейшая диагностика нужна только по новому поручению.',
        ...result };
    }
    const choosing = item.decision === 'вопрос человеку' || item.decision === 'перепривязка: подтвердить замену';
    if (choosing) result.choices = item.choices;
    if (select && !item.choices.includes(select) && select !== item.target &&
        !(item.bindingKnown && item.server === select)) {
      return { ...result, decision: 'выбор устарел', nextAction: 'refresh' };
    }
    if (choosing && !select) {
      return { ok: true, nextAction: 'ask-user', endTurn: true,
        instruction: 'Передай человеку вопрос из summary и дождись однозначного выбора. Имена серверов в choices служат только для выполнения команды.',
        ...choicePrompt(cwd, item, system),
        ...result, awaitingUserChoice: true };
    }
    const target = choosing ? select : item.target;
    // Привязка возможна и до подтверждения, и до подъёма сервера: она выбирает имя, а поднимет его
    // клиент в следующей сессии. Поэтому отсутствие подтверждения здесь — отдельный признак.
    result.nextAction = 'finish-setup';
    const pendingApproval = item.approval === 'no-record' || item.approval === 'rejected';
    if (pendingApproval) result.approvalNeeded = true;
    else if (!target) result.approvalNeeded = false;
    if (target) {
      const selectedLabel = choosing && choicePrompt(cwd, item, system).choiceOptions?.find(option => option.server === target)?.label;
      unchanged();
      const config = JSON.parse(texts.get('config/my/config.json'));
      config.mcpNames = { ...config.mcpNames, [service]: target };
      const next = JSON.stringify(config, null, 2) + '\n';
      atomic(personal, next);
      texts.set('config/my/config.json', next);
      result.bindingWritten = target;
      result.configuredServer = target;
      result.bindingFile = 'config/my/config.json';
      result.server = item.inSession && item.server === target ? target : null;
      result.decision = 'привязка сохранена';
      result.choices = [];
      result.summary = selectedLabel ? `Подключение к ${system} настроено. Выбрано «${selectedLabel}».` :
        `Подключение к ${system} настроено.`;
    } else if (item.binding) {
      result.summary = `Подключение к ${system} уже настроено.`;
    } else {
      result.summary = `Своего подключения к ${system} в настройках этой машины нет — остаётся сервер поставки.`;
    }
    // Привязка идёт до очистки: прерванная операция оставляет оба подключения рабочими, а повтор
    // может закончить чистку.
    if (!target && !item.replacedDelivery) return result;
    unchanged();
    const effective = inspect().services.find(row => row.service === service);
    const section = effective.replacedDelivery?.section;
    if (!section || effective.server !== result.configuredServer) return result;
    // Секция поставки вырезается вместе с привязкой: маршрутизация идёт по mcpNames, и замещённая
    // секция не участвует ни в одном прогоне, пока клиент продолжает поднимать её сервер со своим
    // набором инструментов. Ответ клиента (--list) остаётся признаком подъёма, но чистку не ждёт.
    const settings = JSON.parse(texts.get(SETTINGS_FILE));
    const backup = '.gigacode/state/settings-removed-' + randomUUID() + '.json';
    const backupFile = inside(cwd, backup);
    fs.mkdirSync(path.dirname(backupFile), { recursive: true, mode: 0o700 });
    atomic(backupFile, { mcpServers: { [section]: settings.mcpServers[section] } });
    delete settings.mcpServers[section];
    unchanged();
    atomic(inside(cwd, SETTINGS_FILE), settings);
    result.removedSections.push(section);
    result.backup = backup;
    if (effective.inSession) result.server = effective.server;
    if (!result.bindingWritten) result.summary = `Прежнее подключение к ${system} сохранено.`;
    result.summary += ` Секция поставки ${section} вырезана, её копия — ${backup}.`;
    // Поднятие замены из настроек не следует: без ответа клиента оно остаётся неизвестным, поэтому
    // путь возврата называется сразу, а не после первого отказа.
    if (!effective.inSession) result.summary +=
      ' Поднятие выбранного подключения ещё не подтверждено: если оно не поднимется, секцию возвращают из этой копии.';
    return result;
  } finally { release(); }
}

module.exports = { apply };
