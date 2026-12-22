'use strict';
// Единственный источник фактов о метках выпуска: и проверка готовности копии, и план обновления читают
// метки отсюда и получают одну форму ответа — {tag, commit} либо null. Сетевых обращений нет.
const { execFileSync } = require('node:child_process');
const { GIT_TIMEOUT_MS } = require('./read');

const SHARED_REF = 'refs/remotes/origin/master';
// Выпуск помечается тройкой чисел со знаком v. Метка сборки, служебная или недописанная метка не должна
// становиться ни текущим выпуском копии, ни целью обновления.
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
// Одно окружение чтения на весь обход: без служебных блокировок индекса и без ленивой доводки ссылок.
const GIT_READ_ONLY = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };

// Три состояния различимы: вывод, пустая строка (команда прошла и ничего не нашла) и null (команду
// выполнить не удалось). Отказ не читается как «меток нет» или «дерево чистое».
function gitRunner(cwd) {
  return (...args) => {
    const argv = args[0] === 'status' ? ['--no-optional-locks', ...args] : args;
    // У --is-ancestor ответ задаёт код выхода. Только код 1 означает «нет».
    const ancestry = args[0] === 'merge-base' && args[1] === '--is-ancestor';
    try {
      const output = execFileSync('git', argv, { cwd, env: GIT_READ_ONLY, stdio: ['ignore', 'pipe', 'pipe'],
        timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 * 1024 });
      return ancestry ? true : output.toString();
    } catch (error) {
      return ancestry && error.status === 1 && !error.code ? false : null;
    }
  };
}

const tagsCache = new WeakMap();
// Причина отказа формулируется одинаково во всех потребителях: человек должен услышать «сведений нет»,
// а не «выпусков нет» или «обновлять нечего».
const UNREADABLE = 'Метки выпуска не прочитаны: git не выполнил запрос, поэтому о выпусках ничего не известно';
// Отказ поднимается с меткой ошибки: потребитель различает её по коду, а не по тексту. Правка
// формулировки не должна менять, проглатывается ошибка или нет.
function unreadableError() {
  const error = new Error(UNREADABLE);
  error.code = 'release-tags-unreadable';
  return error;
}
const isUnreadable = error => !!error && error.code === 'release-tags-unreadable';
// Один раскрывающий запрос заменяет перебор rev-parse по каждой метке: готовность копии читается каждую
// сессию. Нерелизные имена отсекаются здесь, чтобы ни один потребитель не выбрал выпуском что-то другое.
// Исходы различимы: `null` — запрос не выполнен, пустая Map — помеченных выпусков нет. Отказ кешится на
// равных с успешным ответом, иначе второй запрос того же обхода выдал бы правду там, где её не узнали.
function releaseTags(git) {
  if (tagsCache.has(git)) return tagsCache.get(git);
  const out = git('for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(*objectname)', 'refs/tags');
  const found = out === null ? null : new Map();
  if (found) for (const line of out.split('\n')) {
    const [name, oid, peeled] = line.split('\t');
    if (name && RELEASE_TAG.test(name) && (peeled || oid)) found.set(name, peeled || oid);
  }
  tagsCache.set(git, found);
  return found;
}
// Старшинство задаёт разбор той же тройки чисел, которой метку признали выпускной: порядок строк ответа
// git на него не влияет, а отказ команды сортировки не может выдать неотсортированный вход за старшинство.
const byVersion = names => [...new Set(names.filter(name => RELEASE_TAG.test(name)))]
  .map(name => ({ name, version: name.slice(1).split('.').map(Number) }))
  .sort((a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2])
  .map(item => item.name);
// Новейший выпуск среди помеченных в истории данного коммита.
function newestRelease(git, commit) {
  if (!commit) return null;
  const known = releaseTags(git);
  if (known === null) throw unreadableError();
  const listed = git('tag', '--merged', commit);
  if (listed === null) throw unreadableError();
  const tag = byVersion(listed.split('\n').filter(Boolean).filter(name => known.has(name)))[0] || null;
  return tag ? { tag, commit: known.get(tag) || null } : null;
}
// Старейший выпуск из названных: сравнение версий, а не порядка списка.
function highestRelease(git, tags) {
  const known = releaseTags(git);
  if (known === null) throw unreadableError();
  const tag = byVersion((tags || []).filter(name => known.has(name)))[0] || null;
  return tag ? { tag, commit: known.get(tag) || null } : null;
}
// Имя выпуска бывает только у коммита, на котором метка и стоит. newestRelease отвечает на вопрос,
// до какого выпуска дошла история, и подменять этим именем произвольную цель нельзя: человек
// услышал бы версию, которая цели не описывает.
function tagForCommit(git, commit) {
  if (!commit) return null;
  const known = releaseTags(git);
  if (known === null) throw unreadableError();
  return byVersion([...known].filter(([, oid]) => oid === commit).map(([name]) => name))[0] || null;
}

module.exports = { SHARED_REF, RELEASE_TAG, GIT_READ_ONLY, UNREADABLE, isUnreadable, gitRunner, releaseTags, newestRelease, highestRelease, tagForCommit };
