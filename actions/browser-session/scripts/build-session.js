'use strict';
// Помощник шага session: собирает состояние подключения из снимков водителя в артефакт и spec сохранения.
// Сети не касается: читает файлы папки прогона, пишет артефакт и spec, в консоль отдаёт только счётчики.
//
//   node actions/browser-session/scripts/build-session.js <выпуск или путь к outputs/…>
//
// Ожидаемые снимки в <прогон>/.run/inputs/:
//   browser-up.json     — stdout команды `up` водителя (может отсутствовать: порт отвечал сразу);
//   browser-status.json — stdout команды `status` водителя после всех перезагрузок окна.
// Отсутствие `up` отличается от «браузер не запускался»: первый случай — порт был поднят человеком,
// второй — шагу нечего читать, и это должно попасть в основание, а не в молчаливое «готово».
const fs = require('node:fs'), path = require('node:path');

const SAFE = require('../../../tools/lib/core/safe-path');
const PATHS = require('../../../tools/lib/core/paths');
const { hostOf, appPartOf, signsOf } = require('../runtime');

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8').trim();
  try { return JSON.parse(text); } catch { return { ошибкаЧтения: text.slice(0, 300) }; }
}

function main() {
  const cwd = process.cwd();
  const raw = String(process.argv[2] || '').replace(/\\/g, '/').replace(/\/$/, '').replace(/\/\.run$/, '');
  const output = path.basename(raw);
  if (!PATHS.validRunFolderName(output)) throw new Error('Нужен точный output прогона');
  const folder = SAFE.inside(cwd, 'outputs/' + output);
  if (raw !== output && path.resolve(cwd, raw) !== path.resolve(folder)) throw new Error('Путь должен указывать на outputs/<output> этой копии');
  const dir = SAFE.inside(folder, '.run');
  const state = JSON.parse(fs.readFileSync(SAFE.inside(dir, 'state.json'), 'utf8'));
  const card = require('../../../tools/lib/integrations/gigacode-run').run(cwd, 'next', { output });

  const inputs = path.join(dir, 'inputs');
  const status = readJson(path.join(inputs, 'browser-status.json'));
  if (!status || !status.порт) {
    throw new Error('Нет снимка состояния: сохраните stdout команды status водителя в ' + path.relative(dir, path.join(inputs, 'browser-status.json')));
  }
  const up = readJson(path.join(inputs, 'browser-up.json'));
  const params = state.params || {};
  const requested = hostOf(params.appUrl);
  // Какую вкладку считать вкладкой приложения, говорит прогон: подстрока из appPart, иначе хост адреса.
  const part = appPartOf(params);
  // Признак завершённого сеанса знает только само приложение, поэтому его фразы приходят параметром
  // прогона. Без них про сеанс здесь не утверждается ничего и готовность держится на других признаках.
  const marked = signsOf(params).length > 0;

  const поднят = status.поднят === 'да' ? 'да' : 'нет';
  const профиль = up && up.профиль ? up.профиль : (поднят === 'да' ? 'уже работал' : 'не запускали');
  const reasons = [];
  if (поднят === 'нет') {
    reasons.push(String(status.основание || `порт ${status.порт} не отвечает: браузер не запущен с портом отладки`));
  } else {
    if (status.вкладкаПриложения === 'нет') reasons.push(String(status.основание || 'вкладка приложения не открыта'));
    if (status.сеанс === 'завершён') reasons.push('сеанс завершён: нужна перезагрузка страницы (location.reload()), переход по якорю не помогает');
    if (status.видимость === 'hidden') reasons.push('окно браузера скрыто: страница недоописывает списки, состояние перечитать после focus или maximize водителя');
    // Молчание страницы — своя причина: чтение неполное, следующим шагом его перечитывают, а не достраивают догадкой.
    if (status.видимость === 'не прочитана') {
      reasons.push(/не ответила/.test(String(status.основание || '')) ? String(status.основание) : 'видимость окна не прочитана');
    }
    if (status.рабочийХост && requested && status.рабочийХост !== requested) {
      reasons.push(`человек работает на «${status.рабочийХост}», а прогон просит «${requested}» — у форм адреса разные сессии входа`);
    }
  }
  const url = String(status.url || '');
  const ready = поднят === 'да' && status.видимость === 'visible'
    && (!marked || status.сеанс === 'работает')
    && url.includes(part) && !!requested && status.рабочийХост === requested;
  // У приложения без переданного признака сеанса готовность держится на видимом окне и вкладке
  // приложения: живость страницы подтверждает следующее содержательное чтение, и это пишут в основание.
  const note = ready && !marked
    ? `признак завершённого сеанса для «${part}» прогоном не передан: готовность держится на видимом окне и вкладке приложения, живость подтвердит следующее чтение`
    : '';

  const value = {
    порт: String(status.порт),
    поднят,
    профиль,
    браузер: String(status.браузер || ''),
    приложение: part,
    рабочийХост: String(status.рабочийХост || ''),
    url,
    видимость: String(status.видимость || 'не прочитана'),
    сеанс: String(status.сеанс || 'не прочитан'),
    готовоКЧтению: ready ? 'да' : 'нет',
    основание: ready ? note : (reasons.join('; ') || 'причина не названа — состояние перечитать')
  };

  fs.mkdirSync(inputs, { recursive: true });
  fs.writeFileSync(path.join(inputs, 'session.json'), JSON.stringify(value, null, 1));
  const spec = { ...card.save, content: value };
  fs.writeFileSync(path.join(inputs, `save-${spec.step}.json`), JSON.stringify(spec));

  console.log(JSON.stringify({
    шаг: spec.step,
    порт: value.порт,
    поднят: value.поднят,
    профиль: value.профиль,
    приложение: value.приложение,
    рабочийХост: value.рабочийХост,
    готовоКЧтению: value.готовоКЧтению,
    основание: value.основание,
    файлов: ['inputs/session.json', `inputs/save-${spec.step}.json`]
  }, null, 1));
}

if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
