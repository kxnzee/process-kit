'use strict';
// Состояние подключений этой машины берётся из сохранённых настроек, а не из подъёма клиента:
// `mcp list` поднимает весь CLI и поочерёдно стучится на каждый сервер (на машине настройки это
// минуты, в контуре GigaCode Desktop — перезаливка сессии), тогда как имена и точки доступа лежат
// в файлах настроек. Из файла клиента, как и в integrations/client-settings.js, читаются только
// имена и адреса (переменные env с окончанием _URL, httpUrl/url); значения доступов и ссылки
// `$secret:` не читаются, не сохраняются и не печатаются.
// Что этим источником НЕ доказывается: поднят ли сервер сейчас и заведены ли значения доступов.
// Объявленное имя никогда не выдаётся за работающее — для этого остаются прямой запуск сервера
// (integrations/local-mcp-check.js --probe), живое чтение системы и разбор вывода клиента,
// сохранённого человеком.
const fs = require('node:fs');
const path = require('node:path');
const { file, endpoints } = require('./client-settings');

const APPROVALS_FILE = 'mcpApprovals.json';

// Клиент читает путь к подтверждениям из этой переменной, поэтому тесты подсовывают свой файл
// тем же способом, а не копанием в ~/.gigacode/.
function approvalsFile() {
  const configured = process.env.QWEN_CODE_MCP_APPROVALS_PATH;
  return configured ? path.resolve(configured) : path.join(path.dirname(file()), APPROVALS_FILE);
}

// Ключ записи — разрешённый путь копии; на Windows клиент хранит его в нижнем регистре.
function projectKey(cwd) {
  const resolved = path.resolve(cwd);
  if (process.platform !== 'win32') return resolved;
  // Git может вернуть длинное имя временной папки, а клиент — короткое (8.3).
  try { return fs.realpathSync.native(resolved).toLowerCase(); }
  catch { return resolved.toLowerCase(); }
}

function recordsOf(approvalsPath) {
  try {
    const data = JSON.parse(fs.readFileSync(approvalsPath, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { records: null, readable: false };
    const key = lowerKeys(process.platform === 'win32', data);
    return { records: key, readable: true };
  } catch {
    return { records: null, readable: false };
  }
}

function lowerKeys(lowercase, data) {
  if (!lowercase) return data;
  const out = {};
  for (const [key, value] of Object.entries(data)) out[key.toLowerCase()] = value;
  return out;
}

// Подтверждение спрашивается только для секций, объявленных в этой копии: пользовательские секции
// клиент поднимает без него, поэтому для них поле остаётся 'not-gated'.
// Форма записи клиента — `<имя>: {hash, status}`. Хеш считается из конфигурации секции внутренним
// кодом клиента и меняться может, поэтому его отсутствие сверять нельзя: 'recorded' означает
// «клиент сохранял подтверждение», а не «секция подтверждена после последней правки». Правку секции
// клиент аннулирует сам, а достоверный признак даёт живое чтение системы.
function approvalOf(state, project, server, gated) {
  if (!gated) return 'not-gated';
  if (!state.readable || !state.records) return 'unreadable';
  // Соседняя копия с подтверждённым сервером того же имени ничего не доказывает этой: запись
  // ищется только по пути текущей копии, иначе «подтверждено» уехало бы из чужой папки.
  const entry = state.records[project];
  const record = entry && typeof entry === 'object' ? entry[server] : null;
  if (!record || typeof record !== 'object') return 'no-record';
  return record.status === 'rejected' ? 'rejected' : 'recorded';
}

function inventory(cwd, { clientFile = null, profile = null } = {}) {
  const settings = profile || endpoints(clientFile ? path.resolve(cwd, clientFile) : undefined);
  const approvalsPath = approvalsFile();
  const approvals = { file: approvalsPath, ...recordsOf(approvalsPath) };
  const key = projectKey(cwd);
  return { ...settings, key, approvals, approvalOf: (server, gated) => approvalOf(approvals, key, server, gated) };
}

module.exports = { inventory, approvalOf, approvalsFile, projectKey };
