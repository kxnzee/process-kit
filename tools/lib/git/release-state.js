'use strict';
// Read-only release fact: есть ли в истории общий выпуск новее того, что уже вошло в копию.
// Сетевых обращений нет: берутся локальные ссылки, а их свежесть помечается отдельно.
// Модуль читают только как библиотеку — у него нет точки входа и он не запускается командой.
const { SHARED_REF, isUnreadable, gitRunner, newestRelease } = require('./release-tags');
const SKILL = 'rk-update';

function commitOf(git, ref) { return git('rev-parse', '--verify', `${ref}^{commit}`)?.trim() || null; }
// Бегунок git передаётся извне только проверкам: рабочий путь всегда читает локальное хранилище копии.
function releaseState(cwd, externalGit) {
  const git = externalGit || gitRunner(cwd);
  const head = commitOf(git, 'HEAD');
  if (!head) return { current: null, available: null, behind: null, newer: false, networkUsed: false, note: 'Коммит копии недоступен' };
  try {
    const current = newestRelease(git, head);
    const shared = commitOf(git, SHARED_REF);
    if (!shared) return { current: current?.tag || null, available: null, behind: null, newer: false, networkUsed: false, note: 'Ссылка origin/master в копии не найдена: состав выпуска проверен неполностью' };
    const available = newestRelease(git, shared);
    // Новым считается выпуск дальше по истории общего уровня, а не просто другая метка.
    const newer = !!available?.commit && available.commit !== current?.commit
      && (!current?.commit || git('merge-base', '--is-ancestor', current.commit, available.commit));
    // Число коммитов позади считается от текущего выпуска; без него якоря нет, и придумывать ноль
    // «из другой ветки» нельзя — остаётся 0 как «считать нечего». Выпуск новее этого не отменяет:
    // копия без метки в истории не могла взять предлагаемый выпуск.
    let behind = newer === null ? null : 0;
    if (newer && current?.commit) {
      const count = git('rev-list', '--count', `${current.commit}..${available.commit}`)?.trim();
      behind = /^\d+$/.test(count) ? Number(count) : null;
    }
    let note = null;
    if (newer === null) note = 'Не удалось сравнить историю выпусков. Повторите проверку обновления.';
    else if (behind === null) note = 'Не удалось посчитать коммиты между выпусками.';
    else if (!newer) note = 'Новее текущего выпуска в локальных ссылках не найдено; цель сверялась без обращения к серверу';
    return { current: current?.tag || null, available: available?.tag || null, behind, newer, networkUsed: false, note };
  } catch (error) {
    // «Метки не прочитаны» и «новее ничего нет» — разные ответы: второе утверждение о содержании уровня,
    // которое на отказе git мы не проверяли. Здесь оно не звучит. Различие держится на метке ошибки,
    // а не на тексте: правка формулировки не должна проглатывать чужие отказы или открывать свой.
    if (!isUnreadable(error)) throw error;
    return { current: null, available: null, behind: null, newer: false, networkUsed: false, note: 'Метки выпуска не прочитаны: о версиях ничего не известно, проверку готовности нужно повторить' };
  }
}
module.exports = { releaseState, SKILL };
