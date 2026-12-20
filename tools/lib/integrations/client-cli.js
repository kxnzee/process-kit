'use strict';

// Путь к командному интерфейсу берётся из объявления самого клиента, а не из имени в PATH: там рядом
// лежит запускач другой сборки, который поднимает рабочий стол вместо режима команд. Порядок: явно
// переданный вход (`--cli`, затем переменная GIGACODE_CLI), путь, который объявил поднявший сессию
// клиент (`QWEN_CODE_CLI`), место установки поставки и только потом имя из PATH — последний шаг нужен
// для запуска вне сессии клиента. Текстовый запускатель проверяется по содержанию: он должен
// выполнять сборку режима команд. Значения доступов модуль не читает и не печатает: наружу уходят
// только разбор вывода и различимая причина отказа.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ENV = 'GIGACODE_CLI';
// Объявление клиента: этим интерфейсом поднята текущая сессия.
const DECLARED = 'QWEN_CODE_CLI';
// Ожидание живого списка: на машине настройки `mcp list` обходил все подключения за 74,6 с, поэтому
// прежнее ожидание в 30 с убивало вызов по SIGTERM и привязка была невозможна в принципе.
const WAIT = 120000;
// Ответ богатой копии (десятки секций подключений) больше дефолтных 1 МиБ Node: без явной границы
// вызов падал бы с ERR_CHILD_PROCESS_STDOUT_MAXBUFFER и читался бы как «интерфейс ответил отказом»,
// хотя интерфейс отвечал нормально — снимок просто не влезал в буфер.
const MAX_BUFFER = 32 * 1024 * 1024;
const REASONS = {
  'entry-missing': 'переданный вход интерфейса не найден',
  'entry-not-cli': 'переданный вход не запускает режим команд',
  'client-missing': 'командный интерфейс не установлен и не найден в PATH',
  'list-timeout': 'интерфейс не ответил за отведённое время',
  'budget-exhausted': 'общий бюджет ожидания исчерпан и вызов не выполнялся',
  'output-too-large': 'ответ интерфейса превысил ограничение буфера',
  'list-failed': 'интерфейс ответил отказом',
};

// Путь внутри установки: на Windows у входа расширение .cmd, на Linux и macOS — без расширения.
function installs() {
  const windows = process.platform === 'win32';
  const suffix = windows ? ['GigaCode', 'resources', 'cli', 'package', 'bin', 'gigacode.cmd']
    : process.platform === 'darwin'
      ? ['GigaCode.app', 'Contents', 'Resources', 'cli', 'package', 'bin', 'gigacode']
      : ['GigaCode', 'resources', 'cli', 'package', 'bin', 'gigacode'];
  const bases = windows ? [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']]
    : process.platform === 'darwin' ? ['/Applications'] : ['/opt'];
  return bases.filter(Boolean).map(base => path.join(base, ...suffix));
}

// .cmd выполняют через cmd.exe, сборку js — через тот же Node, что запускает набор.
function targetOf(file, source) {
  if (process.platform === 'win32' && /\.cmd$/i.test(file)) return { command: 'cmd.exe', args: ['/d', '/c', file], source };
  if (/\.js$/i.test(file)) return { command: process.execPath, args: [file], source };
  return { command: file, args: [], source };
}

// Признак, что запускатель выполняет режим команд, а не поднимает рабочий стол: пакетный вход
// (cmd, bat, sh) должен запускать Node с файлом входа, а не приложение. Сам файл сборки js запуска
// выполняет напрямую, поэтому его содержание не проверяется; двоичный вход тоже принимается как
// есть — его поведение различится уже живым вызовом.
function launchesCli(file) {
  if (!/\.(cmd|bat|sh)$/i.test(file)) return true;
  let text = '';
  try { text = fs.readFileSync(file).slice(0, 4096).toString('utf8'); } catch { return true; }
  if (/node(?:\.exe)?["'\s].*\.js|cli-entry/i.test(text)) return true;
  return !/\.exe/i.test(text);
}

function candidates(cwd, { cli = null }) {
  const list = [];
  // Явный вход человека строже остальных: его отсутствие или форма называются причиной, а не
  // молчаливым переходом к следующему варианту.
  if (cli) list.push({ file: path.resolve(cwd, cli), source: '--cli', strict: true });
  else if (process.env[ENV]) list.push({ file: path.resolve(cwd, process.env[ENV]), source: 'env:' + ENV, strict: true });
  if (process.env[DECLARED]) list.push({ file: process.env[DECLARED], source: 'client', strict: false });
  for (const file of installs()) list.push({ file, source: 'install', strict: false });
  return list;
}

function resolve(cwd, { cli = null } = {}) {
  const skipped = [];
  for (const item of candidates(cwd, { cli })) {
    if (!fs.existsSync(item.file)) {
      if (item.strict) return { target: null, reason: 'entry-missing', source: item.source };
      skipped.push(item.source);
      continue;
    }
    if (!launchesCli(item.file)) {
      if (item.strict) return { target: null, reason: 'entry-not-cli', source: item.source };
      skipped.push(item.source);
      continue;
    }
    return { target: targetOf(item.file, item.source), source: item.source, skipped };
  }
  // Вне сессии клиента объявления нет, а установка может лежать нестандартно: остаётся имя из PATH.
  if (process.platform === 'win32') return { target: { command: 'cmd.exe', args: ['/d', '/c', 'gigacode'], source: 'path' }, source: 'path', skipped };
  return { target: { command: 'gigacode', args: [], source: 'path' }, source: 'path', skipped };
}

function run(cwd, argv, { cli = null, timeout = WAIT } = {}) {
  const { target, reason, source, skipped } = resolve(cwd, { cli });
  if (!target) return { ok: false, reason, source };
  try {
    const output = execFileSync(target.command, [...target.args, ...argv],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: MAX_BUFFER });
    return { ok: true, output, source };
  } catch (error) {
    const code = (error && error.code) || '';
    if (code === 'ENOENT') return { ok: false, reason: 'client-missing', source, skipped: skipped || [] };
    // Длинный ответ и отказ — разные вещи: первое лечится переданным выводом (--list), второе — интерфейсом.
    if (code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER' || code === 'ERR_CHILD_PROCESS_STDERR_MAXBUFFER') {
      return { ok: false, reason: 'output-too-large', source, maxBuffer: MAX_BUFFER };
    }
    if ((error && error.killed) || (error && error.signal) || code === 'ETIMEDOUT') {
      return { ok: false, reason: 'list-timeout', source, timeout };
    }
    return { ok: false, reason: 'list-failed', source };
  }
}

const list = (cwd, options) => run(cwd, ['mcp', 'list'], options);
const secrets = (cwd, options) => run(cwd, ['mcp', 'list-secrets'], options);

module.exports = { ENV, DECLARED, WAIT, MAX_BUFFER, REASONS, installs, resolve, run, list, secrets };
