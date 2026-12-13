'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { inside } = require('../core/safe-path');
const { atomic, lock, hash } = require('../runtime/run-storage');
const { SETTINGS_FILE } = require('./gigacode-settings');
const { loadConfig } = require('./config');
const { currentTurn, sameTurn } = require('../integrations/gigacode-turn');
const mcpList = require('../integrations/mcp-list');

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

// A question left unanswered expires: the next survey drops the stale file and asks again,
// so cleanup never leaves an old choice silently in force.
function dropExpiredChoices(gitDir) {
  let entries;
  try { entries = fs.readdirSync(gitDir); } catch { return; }
  for (const name of entries) {
    if (!/^rockit-choice-[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = path.join(gitDir, name);
    try { if (Date.now() - fs.statSync(file).mtimeMs > 86_400_000) fs.unlinkSync(file); }
    catch { /* A busy or vanished file waits for the next survey. */ }
  }
}

// A second tool call from the same model turn is not the person's answer.
// Direct CLI callers already supply their choice explicitly through --select.
function reviewChoice(cwd, service, select, choices, turn) {
  if (!turn) return { waiting: !select };
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' }).trim();
  const file = path.join(gitDir, 'rockit-choice-' + hash(JSON.stringify([turn.session, service])) + '.json');
  dropExpiredChoices(gitDir);
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (turn.explicitSelection || (previous?.choices.includes(select) && !sameTurn(previous.turn, turn))) {
    return { waiting: false, file: previous ? file : null };
  }
  // Preserve the turn that originally asked, even if the agent surveys again on resumption.
  if (!previous || !choices.every(name => previous.choices.includes(name))) atomic(file, { turn, choices });
  return { waiting: true };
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

async function apply(cwd, { service, select, cli }, survey) {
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
    const liveList = currentList(cwd, cli);
    if (!liveList) return { ...result, server: null, nextAction: 'check-client', decision: 'проверить статус клиента' };
    const inspect = () => survey(cwd, { liveList, service });
    const inventory = inspect();
    const item = inventory.services.find(row => row.service === service);
    if (!item) throw new Error('Алиас отсутствует в справочнике');
    const system = item.displayName && item.displayName !== item.service ? `«${item.displayName}»` : 'системе';
    const turn = currentTurn(cwd, select);
    require('./access-edits').remember(cwd, turn, item);
    result.decision = item.decision;
    result.configuredServer = item.server;
    result.server = item.inSession ? item.server : null;
    if (!item.inSession && !inventory.clientSettings.readable &&
        liveList.servers.some(row => row.state === 'ready' && !row.url && !item.candidates.some(candidate => candidate.server === row.name))) {
      return { ...result, decision: 'проверить профиль клиента', nextAction: 'check-profile',
        clientSettings: inventory.clientSettings, summary: 'Не удалось прочитать профиль клиента и сопоставить работающие подключения.' };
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
    if (select && !(choosing && item.choices.includes(select)) &&
        select !== item.target && !(item.inSession && item.server === select)) {
      return { ...result, decision: 'выбор устарел', nextAction: 'refresh' };
    }
    const choice = choosing ? reviewChoice(cwd, service, select, item.choices, turn) : null;
    if (choice?.waiting) {
      return { ok: true, nextAction: 'ask-user', endTurn: true,
        instruction: 'Передай человеку вопрос из summary. Имена серверов в choices служат только для выполнения команды.',
        ...choicePrompt(cwd, item, system),
        ...result, awaitingUserChoice: true };
    }
    result.nextAction = item.inSession || item.target || select ? 'finish-setup' : 'unavailable';
    if (result.nextAction === 'finish-setup') result.approvalNeeded = false;
    const target = choosing ? select : item.target;
    if (target) {
      const selectedLabel = choosing && choicePrompt(cwd, item, system).choiceOptions?.find(option => option.server === target)?.label;
      unchanged();
      const config = JSON.parse(texts.get('config/my/config.json'));
      config.mcpNames = { ...config.mcpNames, [service]: target };
      const next = JSON.stringify(config, null, 2) + '\n';
      atomic(personal, next);
      if (choice?.file) fs.rmSync(choice.file, { force: true });
      texts.set('config/my/config.json', next);
      result.bindingWritten = target;
      result.configuredServer = target;
      result.bindingFile = 'config/my/config.json';
      result.server = target;
      result.decision = 'привязка сохранена';
      result.choices = [];
      result.summary = selectedLabel ? `Подключение к ${system} настроено. Выбрано «${selectedLabel}».` :
        `Подключение к ${system} настроено.`;
    }
    // Binding first: an interrupted operation leaves both servers available. A retry can finish cleanup.
    if (!target && !item.replacedDelivery) {
      if (item.inSession) result.summary = `Подключение к ${system} уже настроено.`;
      return result;
    }
    unchanged();
    const effective = inspect().services.find(row => row.service === service);
    const section = effective.replacedDelivery?.section;
    if (!section || !effective.inSession || effective.server !== result.server) return result;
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
    if (!result.bindingWritten) result.summary = `Прежнее подключение к ${system} сохранено.`;
    return result;
  } finally { release(); }
}

module.exports = { apply };
