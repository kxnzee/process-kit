// Водитель Chromium DevTools Protocol для видимого браузера сотрудника: любая внутренняя веб-страница,
// в которой сотрудник уже работает.
// Механика одинакова у всех приложений (порт отладки, вкладки, чтение DOM выражениями, клики событиями
// мыши, ввод событиями клавиатуры). Общую механику и её ограничения описывает
// adapters/browser/ADAPTER.md, адрес и маршрут приложения — подключение этого приложения.
// Приложение в код не зашито: свою вкладку задаёт подстрока адреса из `--app` или `--tab`.
// Команды: up [url] | status | waitlogin | ver | targets | open <url> | nav <url> | eval <js> | text [len]
//          | wait <мс> | focus | reveal | maximize | clickel <текст> | typeel <подсказка[#n]> <значение>
//          | clickcard <подстрока карточки> <фрагмент управления> | scrape <регэкспр якоря> [--budget <мс>]
// Опции: --tab <часть url> — вкладка, иначе первая page-вкладка; --app <часть url> — какое приложение
// считать своим в `up`, `status` и `waitlogin` (для этих команд обязательна); --wait <мс> — ожидание
// поднятия порта (по умолчанию 15000); --timeout <мс> — потолок ожидания ответа страницы (по умолчанию
// 5000); --budget <мс> — внутренний бюджет разбора списка (10000). Все ожидания заведены короткими:
// занятой загрузкой странице нельзя позволять держать шаг, а перечитать дешевле, чем догадываться.
// Долго ждут ровно одного — ввода человека: `--login` у `waitlogin`, по умолчанию 30000.
// Вход выполняет только человек, но ожидание его ввода — обычное событие шага, а не вопрос человеку.
// --marker <фраза> (повторяемо) — фразы признака завершённого сеанса читаемого приложения. Их знает
// только само приложение, поэтому они приходят опцией, а не лежат здесь: без них поле `сеанс` остаётся
// «не прочитан». --attr <имя> (повторяемо) — атрибут, по которому страница опознаёт строку списка и её
// управление; --href <подстрока> — какие ссылки строк собирать. Адрес порта перекрывает переменная CDP,
// путь браузера для запуска — RK_BROWSER. --max-runtime <мс> — потолок времени ВСЕЙ команды; по умолчанию
// покрывает её собственное ожидание (`--wait`, `--login`, `--budget`) с запасом на подключение. Нужен потому,
// что ответа бывает мало: процесс обязан выйти сам, пока его не снял молча вызывающий. Молчание порта отдают
// причиной за секунды, а истекшее обращение закрывает соединение — иначе процесс стоит с уже готовым ответом
// (замер 12.12.2026: 43 с ожидания вместо 3 с).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HOST = process.env.CDP || '127.0.0.1:9222';

const argv = process.argv.slice(2);
const cmd = argv.shift() || 'ver';
const opts = { budget: 10000, wait: 15000, timeout: 5000, login: 30000, app: '', markers: [], attrs: [], href: '' };
const rest = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--tab') { opts.tab = argv[++i]; continue; }
  if (argv[i] === '--app') { opts.app = argv[++i]; continue; }
  if (argv[i] === '--marker') { const m = String(argv[++i] || '').trim(); if (m) opts.markers.push(m); continue; }
  if (argv[i] === '--attr') { const a = String(argv[++i] || '').trim(); if (a && !opts.attrs.includes(a)) opts.attrs.push(a); continue; }
  if (argv[i] === '--href') { opts.href = String(argv[++i] || '').trim(); continue; }
  if (argv[i] === '--budget') { opts.budget = Number(argv[++i]) || 10000; continue; }
  if (argv[i] === '--wait') { opts.wait = Number(argv[++i]) || 15000; continue; }
  if (argv[i] === '--timeout') { opts.timeout = Number(argv[++i]) || 5000; continue; }
  if (argv[i] === '--login') { opts.login = Number(argv[++i]) || 30000; continue; }
  if (argv[i] === '--max-runtime') { opts.maxRuntime = Number(argv[++i]) || 0; continue; }
  rest.push(argv[i]);
}
// Регулярка признака завершённого сеанса собирается из переданных фраз: текст страницы для сравнения
// сжимается без пробелов, поэтому и фразы приводятся к слитому виду. Без фраз признака нет — тогда про
// сеанс ничего не утверждается.
function markerRegExp() {
  const parts = opts.markers.map((m) => m.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
  return parts.length ? parts.join('|') : '';
}
// Имя атрибута, по которому у страницы опознаются строка списка и её управление. По умолчанию взято имя из
// интерфейсного комплекта страниц, где механику наблюдали живьём; у страницы со своей разметкой его называют
// опцией `--attr` (повторяемо). `--href <подстрока>` собирает дополнительно ссылки строк, только свои.
const TID_ATTRS = opts.attrs.length ? opts.attrs : ['data-fui-tid'];
// Команды чтения и нажатия попадают в первую page-вкладку, если вкладку не назвали. Когда названо
// своё приложение, логичнее читать его вкладку: в браузере сотрудника открыты и другие сайты.
if (!opts.tab && opts.app) opts.tab = opts.app;

// Сколько ждут ответа самого порта отладки. Мёртвый порт обязан отдаться причиной за секунды: у исполнителя
// шага своё ожидание, и ждать сетевого таймаута системы он не должен.
const PORT_WAIT = 2000;

// Флаги, из-за которых окно браузера не считается фоновым, даже когда оно перекрыто или свёрнуто. Это
// переключатели самого Chromium — они работают одинаково на Windows, macOS и Linux и ничего не говорят
// операционной системе про активацию окна, поэтому способ не зависит от платформы и не дергает окно
// человека. Команды проявки окна (`reveal`) они не заменяют: флаги действуют только на браузер, который
// подняли этим запуском.
const VISIBILITY_FLAGS = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

// Потолок времени всей команды. Страница или порт держат обращение неограниченно; даже когда причина уже
// напечатана, незакрытое соединение держит процесс, а вызывающий снимает его молча — без итога и без
// основания. Поэтому команда выходит сама по потолку: 20 с либо собственное ожидание команды плюс запас
// на подключение. Долгими ожиданиями остаются подъём порта (`--wait`) и вход человека (`--login`).
const CEILING = Math.max(
  20000,
  10000 + (cmd === 'up' ? opts.wait : cmd === 'waitlogin' ? opts.login : cmd === 'scrape' ? opts.budget : 0),
  Number(opts.maxRuntime) || 0,
);
setTimeout(() => {
  console.error(`ОШИБКА: команда «${cmd}» не завершилась за ${CEILING} мс: порт отладки или страница держат обращение — этот итог не чтение, состояние перечитывают заново`);
  process.exit(1);
}, CEILING).unref();

async function http(path, method = 'GET', ms) {
  // Ответ порта ждут коротко и молчание называют причиной: «fetch failed» ничего не объясняет исполнителю,
  // а между «браузер закрыли» и «порт не поднят» разницы для шага нет — в обоих случаях обращения нет.
  const limit = Math.max(500, Math.min(Number(ms) || PORT_WAIT, Number(opts.timeout) || PORT_WAIT));
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), limit);
  try {
    const res = await fetch(`http://${HOST}${path}`, { method, signal: ctl.signal });
    const text = await res.text();
    try { return JSON.parse(text); } catch { return text; }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`порт ${HOST} не ответил за ${limit} мс: браузер закрыт или порт отладки не поднят — живым подключение не считается`);
    }
    throw new Error(`порт ${HOST} не отвечает (${err.message}): браузер закрыт или порт отладки не поднят`);
  } finally {
    clearTimeout(timer);
  }
}

function pickPage(pages, urlPart) {
  if (!pages.length) throw new Error('открытых вкладок нет');
  if (!urlPart) return pages[0];
  const hit = pages.find((t) => (t.url || '').includes(urlPart));
  if (!hit) throw new Error(`вкладка с "${urlPart}" не найдена; открыто: ${pages.map((p) => p.url).join(' | ')}`);
  return hit;
}

// Потолок ожидания ответа. Страница, занятая загрузкой тяжёлого интерфейса, держит команду отладки
// сколько угодно долго, а исполнителю шага нужен результат сейчас: ожидание кончается по --timeout, и
// работать продолжают с тем, что прочитано, непрочитанное так и помечая.
function withTimeout(promise, ms, что) {
  const limit = Math.max(1000, Number(ms) || 15000);
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${что} не ответила за ${limit} мс: продолжать тем, что прочитано, непрочитанное так и оставить непрочитанным`)), limit);
    }),
  ]);
}

// Служебные обращения — переход, поднятие и разворот окна — отвечают сразу либо не отвечают вовсе: ждать им
// страницу под загрузкой незачем, хватает короткого потолка. Чтение списка или формы ждёт дольше, до --timeout.
function quickSend(send, method, params) {
  return withTimeout(send(method, params), Math.min(3000, Math.max(500, opts.timeout)), method);
}

function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 0;
  return new Promise((resolve, reject) => {
    // У подключения к порту свой короткий потолок: висящий websocket не должен держать команду дольше, чем
    // держала бы её страница. Отказ закрывает соединение, иначе оно удержит процесс уже после причины.
    // Закрывают однократно: закрытие уже оборванного соединения снова даёт событие ошибки, а повторный
    // отказ в том же обработчике уходит в рекурсию (замер 12.12.2026 — «Maximum call stack size exceeded»).
    const limit = Math.min(3000, Math.max(500, opts.timeout));
    let settled = false;
    const rejectOnce = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
      } catch { /* соединение уже закрыто */ }
      reject(new Error(message));
    };
    const timer = setTimeout(() => {
      rejectOnce(`порт ${HOST} не ответил по websocket за ${limit} мс: браузер закрыт или порт отладки не поднят`);
    }, limit);
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ws, send });
    });
    ws.addEventListener('error', () => {
      rejectOnce(`порт ${HOST} не отвечает по websocket: браузер закрыт или порт отладки не поднят`);
    });
    function send(method, params, limitMs) {
      // Истекшее обращение закрывает соединение: занятая загрузкой страница не ответит уже никогда, а
      // открытый сокет держит процесс живым после того, как причина напечатана (замер 12.12.2026 — команда
      // стояла 43 с после готового ответа через 3 с). Ожидание короче по умолчанию; длинным обращениям
      // (разбор списка) потолок задают отдельно — под их собственный бюджет.
      return withTimeout(new Promise((res2, rej) => {
        const id = ++seq;
        pending.set(id, { resolve: res2, reject: rej });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      }), Math.max(500, Number(limitMs) || opts.timeout), 'страница').catch((err) => {
        try { ws.close(); } catch { /* соединение уже закрыто */ }
        throw err;
      });
    }
  }).then((api) => {
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    return api;
  });
}

async function evaluate(wsUrl, expression, limitMs) {
  const { ws, send } = await attach(wsUrl);
  try {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, limitMs);
    if (out.exceptionDetails) throw new Error(JSON.stringify(out.exceptionDetails));
    return out.result && out.result.value;
  } finally {
    ws.close();
  }
}

async function pageTarget() {
  const list = await http('/json/list');
  if (typeof list === 'string') throw new Error(`порт отвечает не-JSON: ${list.slice(0, 200)}`);
  return pickPage(list.filter((t) => t.type === 'page'), opts.tab);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ответ команды готов — процессу пора выходить: соединение со страницей, которая ничего не отвечает,
// держит его и после закрытия (замер 12.12.2026 — 43 с вместо 3 с). Выход ждёт сброса stdout, чтобы
// снимок в файл или канал не обрезался, и подстрахован коротким пределом на случай молчащего канала.
function finish(code) {
  process.exitCode = code;
  process.stdout.write('', () => process.exit(code));
  setTimeout(() => process.exit(code), 2000).unref();
}

// Поднятие браузера с портом отладки. Первый заход — обычный профиль: если браузер не запущен,
// порт поднимается на привычном профиле и входе сотрудника. Если процесс браузера уже работает без
// порта, второе окно того же профиля порт не открывает — тогда вторая попытка идёт с изолированным
// профилем, и вход по СУДИР в нём выполняет только человек. Процессы не убиваются, окна не закрываются,
// рабочий профиль не перезаписывается.
const BROWSER_PATHS = {
  win32: [
    'C:\\Program Files\\SberBrowser\\Application\\sberbrowser.exe',
    'C:\\Program Files (x86)\\SberBrowser\\Application\\sberbrowser.exe',
  ],
  darwin: ['/Applications/SberBrowser.app/Contents/MacOS/SberBrowser'],
  linux: ['/usr/bin/sberbrowser-browser', '/usr/bin/sberbrowser', '/opt/sberbrowser/sberbrowser-browser'],
};

function browserBinary() {
  if (process.env.RK_BROWSER) return process.env.RK_BROWSER;
  return (BROWSER_PATHS[process.platform] || []).find((p) => fs.existsSync(p)) || null;
}

async function alive(timeoutMs) {
  // Опрос порта не оставляет висящего обращения: снятое по ожиданию соединение держало бы процесс живым
  // после того, как ответ команды уже напечатан.
  const limit = Math.max(500, Number(timeoutMs) || 1500);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), limit);
  try {
    await fetch(`http://${HOST}/json/version`, { signal: ctl.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function launch(bin, args) {
  const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid || null;
}

async function ensureUp(url, waitMs) {
  const port = HOST.slice(HOST.lastIndexOf(':') + 1);
  const bin = browserBinary();
  const profileDir = path.join(os.tmpdir(), 'rk-debug-profile');
  // Скрытое окно по умолчанию становится фоновым: Chromium дросселирует его отрисовку и таймеры, страница
  // перестаёт дорисовывать порционовые списки и отдаёт формы кнопкой «Обновить». Эти три флага относятся к
  // самому Chromium, одинаковы на Windows, macOS и Linux и никак не трогают окно человека — окно остаётся
  // там, где оно было. Передать их можно только тому браузеру, который поднимаем мы: работающему заранее
  // браузеру человека их не добавить, и `up` честно сообщает об этом в поле `окна`.
  const common = [
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    ...VISIBILITY_FLAGS,
  ];
  const attempts = [
    { профиль: 'обычный профиль', args: bin ? [...common] : [] },
    { профиль: 'изолированный профиль', args: bin ? [...common, `--user-data-dir=${profileDir}`, '--disable-session-crashed-bubble'] : [] },
  ];
  if (!bin) {
    return { порт: HOST, поднят: 'нет', профиль: 'не запускали', браузер: null, браузерНеНайден: `браузер не найден по путям ${process.platform}, укажи RK_BROWSER` };
  }
  for (const attempt of attempts) {
    const pid = launch(bin, url ? [...attempt.args, url] : attempt.args);
    const deadline = Date.now() + Math.max(5000, Math.floor(waitMs / attempts.length));
    while (Date.now() < deadline) {
      if (await alive(1200)) {
        return { порт: HOST, поднят: 'да', профиль: attempt.профиль, браузер: bin, процесс: pid, окна: 'окно не трогали: флаги фоновости переданы при запуске' };
      }
      await sleep(1000);
    }
  }
  return {
    порт: HOST,
    поднят: 'нет',
    профиль: attempts[attempts.length - 1].профиль,
    браузер: bin,
    основание: `порт ${HOST} не поднялся за ${waitMs} мс: браузер уже работал без порта отладки или запускается дольше ожидания`,
    вход: url ? 'нужен вход по СУДИР, его выполняет человек' : undefined,
  };
}

// Состояние readiness одним JSON: поднят ли порт, есть ли вкладка приложения, жив ли сеанс, видно ли окно.
// Какую вкладку считать вкладкой приложения, задаёт --app (подстрока адреса) — для `status` она обязательна.
// Поле `сеанс` читается только когда признаки завершённого сеанса переданы опциями --marker: их знает
// приложение, а не способ доступа. Без них поле остаётся пустым, и ниже оно записывается «не прочитан».
function stateExpression() {
  const re = markerRegExp();
  const check = re ? `/${re}/.test(t)?'завершён':'работает'` : 'null';
  return "(()=>{const t=(document.body?document.body.innerText:'').replace(/\\s+/g,'');"
    + `return JSON.stringify({url:location.href,заголовок:document.title,видимость:document.visibilityState,сеанс:${check}})})()`;
}

async function readState() {
  const list = await http('/json/list');
  if (typeof list === 'string') throw new Error(`порт отвечает не-JSON: ${list.slice(0, 200)}`);
  const pages = list.filter((t) => t.type === 'page');
  const app = pages.find((t) => (t.url || '').includes(opts.app));
  const ver = await http('/json/version');
  // Видимость и сеанс читают только по вкладке приложения: состояние другой страницы про доступ не говорит.
  // Ответ ждём не дольше --timeout — занятой загрузке странице не позволяется держать шаг. Её молчание
  // остаётся молчанием: видимость и сеанс пишутся непрочитанными, адрес и заголовок берутся из списка
  // вкладок, которые порт отдал без обращений к странице.
  let state = null;
  let молчание = '';
  if (app) {
    try { state = await evaluate(app.webSocketDebuggerUrl, stateExpression()); } catch (error) { молчание = error.message; }
  }
  const parsed = typeof state === 'string' ? JSON.parse(state) : state || {};
  // Признак завершённого сеанса известен только тогда, когда фразы признака передали этому вызову; иначе
  // поле остаётся непрочитанным: пустой ответ страницы выглядел бы как живой доступ.
  const marked = !!markerRegExp();
  const address = parsed.url || (app ? app.url : '');
  let host = '';
  try { host = new URL(address).host; } catch { host = ''; }
  const основания = [];
  if (!app) основания.push(`вкладка приложения «${opts.app}» не открыта: видимость и сеанс не прочитаны`);
  else if (молчание) основания.push(`страница приложения не ответила: ${молчание}`);
  else if (!marked) основания.push(`признак завершённого сеанса для «${opts.app}» не передан (--marker): сеанс не прочитан`);
  return {
    порт: HOST,
    поднят: 'да',
    браузер: ver && ver.Browser ? ver.Browser : null,
    вкладок: pages.length,
    приложение: opts.app,
    вкладкаПриложения: app ? 'да' : 'нет',
    рабочийХост: host,
    видимость: parsed.видимость || 'не прочитана',
    сеанс: marked && app && !молчание ? parsed.сеанс || 'не прочитан' : 'не прочитан',
    url: address,
    заголовок: parsed.заголовок || (app && app.title ? app.title : ''),
    вкладки: pages.map((t) => t.url).slice(0, 12),
    ...(основания.length ? { основание: основания.join('; ') } : {}),
  };
}

// Разбор страницы на строки по якорю: самый текст-узла, подходящий под регулярку, поднимается
// до ближайшего родителя, чей текст ещё похож на одну карточку (не на весь список). Так список
// строк читается без знания точных классов и не ломается при смене вёрстки. Дорогой обход всего
// дерева запрещён: он выводит команду за таймаут инструмента.
function extractExpression(anchor, budgetMs, signSource, attrs, hrefPart) {
  return `(async()=>{
const BUDGET=Date.now()+${budgetMs};
const A=${JSON.stringify(anchor)};
const SIGN=${JSON.stringify(signSource || '')};
const ATTRS=${JSON.stringify(attrs && attrs.length ? attrs : TID_ATTRS)};
const HREF=${JSON.stringify(hrefPart || '')};
const re=new RegExp(A);
const norm=(s)=>(s||'').replace(/\\u00a0/g,' ').replace(/\\s+/g,' ').trim();
const out={url:location.href,title:document.title,видимость:document.visibilityState,сеанс:'не прочитан',строк:0,обрезано:false,фильтры:[],строки:[]};
const seen=new Set(),tids=new Set(),hrefs=new Set();
const body=document.body;
if(!body){out.ошибка='документ пуст';return JSON.stringify(out);}
if(SIGN){out.сеанс=new RegExp(SIGN).test((body.textContent||'').replace(/\\s+/g,''))?'завершён':'работает';}
const boxes=[...document.querySelectorAll('input[type=checkbox]')];
for(const b of boxes.slice(0,12)){
  let el=b,label='',depth=0;
  while(el&&depth<5){const t=norm(el.textContent);if(t&&t.length<60){label=t;break;}el=el.parentElement;depth++;}
  out.фильтры.push({подпись:label,отмечен:!!b.checked});
}
const w=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
let node;
while((node=w.nextNode())){
  if(Date.now()>BUDGET){out.обрезано=true;break;}
  const t=norm(node.nodeValue);
  if(!t||!re.test(t))continue;
  let el=node.parentElement,root=null,depth=0;
  while(el&&depth<9){
    const full=norm(el.textContent);
    if(full.length>900)break;
    if(full.length>=t.length)root=el;
    el=el.parentElement;depth++;
  }
  if(!root||seen.has(root))continue;
  seen.add(root);
  const tid=[],href=[];
  for(const name of ATTRS){for(const e of root.querySelectorAll('['+name+']')){const v=e.getAttribute(name);if(v&&!tids.has(v)){tids.add(v);tid.push(v);}}}
  for(const a of root.querySelectorAll('a[href]')){const v=a.getAttribute('href');if(v&&(!HREF||v.includes(HREF))&&!hrefs.has(v)){hrefs.add(v);href.push(v);}}
  out.строки.push({текст:norm(root.textContent).slice(0,700),tid,href});
  out.строк++;
}
out.признаки=[...tids].slice(0,40);
return JSON.stringify(out);
})()`;
}

(async () => {
  if (cmd === 'up') {
    const url = rest[0] || '';
    // Свою вкладку ищут по подстроке адреса: если её не назвали, берут хост открываемого адреса.
    if (!opts.app && url) { try { opts.app = new URL(url).host; } catch { throw new Error(`up: адрес «${url}» не читается, укажи --app <часть адреса>`); } }
    if (!opts.app) throw new Error('up: нужна опция --app <часть адреса> или адрес для открытия вкладки');
    const state = {};
    if (await alive(2000)) {
      // Браузер человека уже работал с портом: флаги фоновости к нему не применить — их передают только при
      // запуске. Скрытое окно здесь лечат командой `reveal` или словами человека, а не молчаливым допущением,
      // что страница дорисует.
      Object.assign(state, {
        порт: HOST,
        поднят: 'да',
        профиль: 'уже работал',
        браузер: browserBinary(),
        окна: 'браузер поднят не этим запуском: флаги фоновости не применить, скрытое окно проявляют командой reveal',
      });
    } else {
      Object.assign(state, await ensureUp(url, opts.wait));
    }
    if (state.поднят === 'да' && url) {
      const found = (await http('/json/list')).filter((t) => t.type === 'page').some((t) => (t.url || '').includes(opts.app));
      if (!found) {
        await http(`/json/new?url=${encodeURIComponent(url)}`, 'PUT');
        // Только дали команду поднять вкладку и перечитывают список; самой вкладке на рисование времени не ждут.
        await sleep(1000);
      }
    }
    console.log(JSON.stringify(state, null, 2));
    return;
  }
  if (cmd === 'status') {
    if (!opts.app) throw new Error('status: нужна опция --app <часть адреса> — скажите, какое приложение считать своим');
    if (!(await alive(2500))) {
      console.log(JSON.stringify({
        порт: HOST,
        поднят: 'нет',
        профиль: 'не запускали',
        приложение: opts.app,
        вкладкаПриложения: 'нет',
        рабочийХост: '',
        видимость: 'не прочитана',
        сеанс: 'не прочитан',
        url: '',
        основание: `порт ${HOST} не отвечает: браузер не запущен с портом отладки`,
      }, null, 2));
      return;
    }
    console.log(JSON.stringify(await readState(), null, 2));
    return;
  }
  if (cmd === 'waitlogin') {
    // Код входа вводит только человек, но его ввод не означает вопроса человеку и не ждёт фиксированной
    // паузы: страница сама уводит в приложение, как только ввод закончен. Поэтому коротким опросом порта
    // ждут это событие до `--login` и отвечают тем же состоянием, что `status`, плюс поля `дождался` и
    // `ждал`. Значения доступа команда не читает и не вводит, ей нужен только список вкладок.
    // Это ветвление, а не обязательный шаг: когда `status` сразу отдаёт свою вкладку и живой сеанс,
    // входа нет и команду не запускают. Запускать её до открытия адреса тоже нельзя — сама вкладка
    // не появится, а ожидание истечёт впустую.
    if (!opts.app) throw new Error('waitlogin: нужна опция --app <часть адреса> — скажите, какое приложение считать своим');
    if (!(await alive(2500))) {
      console.log(JSON.stringify({
        порт: HOST,
        поднят: 'нет',
        приложение: opts.app,
        вкладкаПриложения: 'нет',
        видимость: 'не прочитана',
        сеанс: 'не прочитан',
        url: '',
        дождался: 'нет',
        ждал: 0,
        основание: `порт ${HOST} не отвечает: браузер не запущен с портом отладки — входа не ждать, сначала поднять браузер`,
      }, null, 2));
      return;
    }
    const limit = Math.max(1000, opts.login);
    const started = Date.now();
    let state = null;
    let отказ = '';
    const poll = async () => {
      try {
        // Опрос повторяется, поэтому каждая попытка читает коротко: занятой загрузкой странице не позволяется
        // держать одну попытку дольше короткого потолка, иначе полное ожидание вылезло бы за потолок команды.
        const snapshot = await withTimeout(readState(), Math.min(3000, Math.max(500, opts.timeout)), 'очередное чтение состояния');
        if (snapshot) state = snapshot;
        отказ = '';
      } catch (error) {
        // Не прочиталось — последнее удачное состояние остаётся и ожидание идёт дальше до `--login`: молчание
        // страницы не должно обрывать ожидание раньше срока и превращать его в отказ.
        отказ = error.message;
      }
    };
    await poll();
    let ждал = Date.now() - started;
    while ((!state || state.вкладкаПриложения !== 'да') && ждал < limit) {
      await sleep(1000);
      await poll();
      ждал = Date.now() - started;
    }
    if (!state) {
      const поднят = (await alive(2000)) ? 'да' : 'нет';
      console.log(JSON.stringify({
        порт: HOST,
        поднят: поднят,
        приложение: opts.app,
        вкладкаПриложения: 'нет',
        видимость: 'не прочитана',
        сеанс: 'не прочитан',
        url: '',
        дождался: 'нет',
        ждал: ждал,
        основание: поднят === 'да'
          ? `порт отвечает, но состояние прочитать не удалось: ${отказ}`
          : `порт ${HOST} перестал отвечать во время ожидания входа: ${отказ}`,
      }, null, 2));
      return;
    }
    const дождался = state.вкладкаПриложения === 'да';
    console.log(JSON.stringify({
      ...state,
      ...(дождался ? {} : {
        основание: [state.основание, отказ, `вход за ${ждал} мс ожидания не появился`]
          .filter(Boolean).join('; ') + ' — код вводит только человек, но возможно и входа не требовалось; сверяют url из ответа и обращаются к нему',
      }),
      дождался: дождался ? 'да' : 'нет',
      ждал: ждал,
    }, null, 2));
    return;
  }
  if (cmd === 'ver') {
    console.log(JSON.stringify(await http('/json/version'), null, 2));
    return;
  }
  if (cmd === 'targets') {
    const list = await http('/json/list');
    for (const t of list.filter((x) => x.type === 'page')) console.log(`${t.id}\t${t.title}\t${t.url}`);
    return;
  }
  if (cmd === 'open') {
    console.log(JSON.stringify(await http(`/json/new?url=${encodeURIComponent(rest[0])}`, 'PUT'), null, 2));
    return;
  }
  const target = await pageTarget();
  if (cmd === 'nav') {
    // Переход подтверждают перечитыванием адреса: Page.navigate отвечает ещё до загрузки страницы. Соединение
    // закрывают сразу, чтобы обратный путь страницы не держал команду.
    const { ws, send } = await attach(target.webSocketDebuggerUrl);
    try {
      console.log(JSON.stringify(await quickSend(send, 'Page.navigate', { url: rest[0] }), null, 2));
    } finally {
      ws.close();
    }
    await sleep(1000);
    console.log('текущая вкладка: ' + (await pageTarget()).url);
    return;
  }
  if (cmd === 'focus') {
    // Поднятие окна не имеет права стоять: страница под загрузкой не отвечает и на Page.bringToFront, и тогда
    // человеку должна быть видна причина, а не молчание команды.
    const { ws, send } = await attach(target.webSocketDebuggerUrl);
    try {
      console.log(JSON.stringify(await quickSend(send, 'Page.bringToFront', {})));
    } finally {
      ws.close();
    }
    return;
  }
  if (cmd === 'reveal') {
    // Проявка скрытого окна только средствами протокола — одним и тем же кодом на Windows, macOS и Linux.
    // Системной активацией окна агент не владеет ни на одной из платформ, а звать ради неё оболочку рабочей
    // станции значило бы получить три разных пути поведения и право дергать чужие окна. Здесь каждый способ
    // фиксируется перечитыванием видимости: «стало visible» означает прочитанный факт, а не обещанную
    // дорисовку, и отказ способа остаётся в шагах, а не в молчании.
    const readVis = async () => {
      try {
        return String(await evaluate(target.webSocketDebuggerUrl, 'document.visibilityState')) || 'не прочитана';
      } catch (error) {
        return `не прочитана: ${error.message}`;
      }
    };
    const шаги = [];
    const записать = async (способ, выполнить) => {
      let основание = '';
      try { await выполнить(); } catch (error) { основание = error.message; }
      шаги.push({ способ, видимость: await readVis(), ...(основание ? { основание } : {}) });
    };
    const было = await readVis();

    // Поднятие вкладки и эмуляция фокуса идут в одном соединении: последняя живёт ровно до его закрытия
    // (замер 12.12.2026), поэтому её перечитывают здесь же, а не следующим обращением.
    let page = null;
    try {
      page = await attach(target.webSocketDebuggerUrl);
      await записать('Page.bringToFront', () => quickSend(page.send, 'Page.bringToFront', {}));
      await записать('Emulation.setFocusEmulationEnabled', () => quickSend(page.send, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
    } catch (error) {
      шаги.push({ способ: 'обращение к вкладке', видимость: 'не прочитана', основание: error.message });
    } finally {
      if (page) { try { page.ws.close(); } catch { /* соединение уже закрыто */ } }
    }

    // Окно разворачивают только из свёрнутого состояния и сначала читают текущее: схлопнуть maximized-окно
    // человека до normal — правка чужого окна, а не проявка.
    try {
      const ver = await http('/json/version');
      const browser = await attach(ver.webSocketDebuggerUrl);
      try {
        const win = await quickSend(browser.send, 'Browser.getWindowForTarget', { targetId: target.id });
        const границы = await quickSend(browser.send, 'Browser.getWindowBounds', { windowId: win.windowId });
        const состояние = (границы && границы.bounds && границы.bounds.windowState) || 'не прочитано';
        if (состояние === 'minimized') {
          await записать('Browser.setWindowBounds из состояния minimized', () => quickSend(browser.send, 'Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } }));
        } else {
          шаги.push({ способ: `окно в состоянии «${состояние}»: менять его не стали`, видимость: await readVis() });
        }
      } finally {
        try { browser.ws.close(); } catch { /* соединение уже закрыто */ }
      }
    } catch (error) {
      шаги.push({ способ: 'Browser.getWindowForTarget', видимость: 'не прочитана', основание: error.message });
    }

    const стало = await readVis();
    console.log(JSON.stringify({
      порт: HOST,
      вкладка: target.url,
      было,
      стало,
      шаги,
      основание: стало === 'visible'
        ? 'видимость после способов прочитана как visible: состояние перечитывают `status`, а дорисовку подтверждает чтение страницы'
        : String(стало).startsWith('не прочитана')
          ? 'видимость после способов не прочиталась: страница молчит — это не «окно видно», состояние перечитывают заново'
          : 'окно осталось скрытым: средств протокола не хватило — шаг до записи останавливают и просят человека развернуть окно, нажимать вслепую нельзя',
    }, null, 2));
    return;
  }
  if (cmd === 'wait') {
    await sleep(Number(rest[0]) || 1000);
    console.log('ok');
    return;
  }
  if (cmd === 'maximize') {
    // Список комнат порционовый и дорисовывается только в видимом окне узкой высоты не показывает.
    const ver = await http('/json/version');
    const { ws, send } = await attach(ver.webSocketDebuggerUrl);
    try {
      const win = await quickSend(send, 'Browser.getWindowForTarget', { targetId: target.id });
      await quickSend(send, 'Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
      const bounds = await quickSend(send, 'Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'maximized' } });
      console.log(`окно ${win.windowId}: ${JSON.stringify(bounds.bounds || {})}`);
    } finally {
      ws.close();
    }
    return;
  }
  if (cmd === 'clickel') {
    // Клик настоящими мышью: реактивные контролы не открываются на синтетический MouseEvent.
    const want = rest.join(' ').trim();
    const place = await evaluate(target.webSocketDebuggerUrl,
      "(()=>{const els=[...document.querySelectorAll('div,span,button,a,li')].filter(e=>(e.innerText||'').trim()==='" + want.replace(/'/g, '') + "');if(!els.length)return 'НЕТ ЭЛЕМЕНТА';els.sort((x,y)=>x.childElementCount-y.childElementCount);const el=els[0];el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();return Math.round(r.x+r.width/2)+','+Math.round(r.y+r.height/2)+','+el.tagName})()");
    if (!place || place === 'НЕТ ЭЛЕМЕНТА') throw new Error(`элемент "${want}" не найден`);
    const [x, y, tag] = String(place).split(',');
    if (!Number.isFinite(Number(x))) throw new Error(`не удалось измерить элемент: ${place}`);
    const { ws, send } = await attach(target.webSocketDebuggerUrl);
    try {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Number(x), y: Number(y) });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Number(x), y: Number(y), button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Number(x), y: Number(y), button: 'left', clickCount: 1 });
      await sleep(150);
    } finally {
      ws.close();
    }
    console.log(`клик мышью по ${tag} (${x},${y}) :: ${want}`);
    return;
  }
  if (cmd === 'typeel') {
    // Ввод настоящими клавишами в поле по фрагменту подсказки: реактивные маски отбрасывают
    // программное значение, а маска времени пересчитывает конец по началу только на клавиши.
    const want = rest[0] || '';
    const value = rest.slice(1).join('');
    const hit = want.match(/^(.*)#(\d+)$/);
    const sub = hit ? hit[1] : want;
    const nth = hit ? Number(hit[2]) : 0;
    const state = await evaluate(target.webSocketDebuggerUrl,
      "(()=>{const f=[...document.querySelectorAll('input')].filter(e=>(e.placeholder||'').includes('" + sub + "'));if(f.length<=" + nth + ")return 'НЕТ ПОЛЯ';f[" + nth + "].focus();f[" + nth + "].select();return 'в фокусе:'+f[" + nth + "].placeholder+', значение:'+f[" + nth + "].value})()");
    if (!state || state === 'НЕТ ПОЛЯ') throw new Error(`поле с подсказкой "${want}" не найдено`);
    const { ws, send } = await attach(target.webSocketDebuggerUrl);
    const key = async (params) => { await send('Input.dispatchKeyEvent', params); await sleep(60); };
    try {
      await key({ type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await key({ type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await key({ type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await key({ type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      for (const ch of value) {
        const digit = /[0-9]/.test(ch);
        const code = digit ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
        const vk = digit ? 48 + Number(ch) : ch.toUpperCase().charCodeAt(0);
        await key({ type: 'keyDown', key: ch, text: ch, code, windowsVirtualKeyCode: vk });
        await key({ type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk });
      }
    } finally {
      ws.close();
    }
    console.log(`${state} → введено «${value}»`);
    return;
  }
  if (cmd === 'clickcard') {
    // Клик по управлению внутри карточки с нужным текстом: карточку ищут по подстроке текста, управление —
    // по значению атрибута-маркера (или короткому тексту). Управление появляется только у карточки под
    // курсором, поэтому первым делом наводится мышь.
    const want = rest[0] || '';
    const tidPart = rest[1] || '';
    if (!want) throw new Error('clickcard: нужна подстрока текста карточки');
    if (!tidPart) throw new Error(`clickcard: нужен фрагмент управления — значение атрибута «${TID_ATTRS.join('», «')}» или его короткий текст`);
    const { ws, send } = await attach(target.webSocketDebuggerUrl);
    const at = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      const v = r && r.result ? r.result.value : null;
      return typeof v === 'string' ? JSON.parse(v) : null;
    };
    try {
      const card = await at("(()=>{const norm=s=>(s||'').replace(/\\u00a0/g,' ').replace(/\\s+/g,' ').trim();const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;const W=" + JSON.stringify(want) + ";while((n=w.nextNode())){if(!norm(n.nodeValue).includes(W))continue;let el=n.parentElement,root=null,d=0;while(el&&d<9){const t=norm(el.textContent);if(t.length>900)break;if(t.length>=norm(n.nodeValue).length)root=el;el=el.parentElement;d++;}if(!root)continue;document.querySelectorAll('[data-rk-card]').forEach(e=>e.removeAttribute('data-rk-card'));root.setAttribute('data-rk-card','1');root.scrollIntoView({block:'center',inline:'center'});const r=root.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+Math.round(r.height)/2),текст:norm(root.textContent).slice(0,160)})}return null})()");
      if (!card) throw new Error(`карточка «${want}» не найдена`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: card.x, y: card.y });
      await sleep(400);
      const hit = await at("(()=>{const root=document.querySelector('[data-rk-card]');if(!root)return null;const ATTRS=" + JSON.stringify(TID_ATTRS) + ";const W=" + JSON.stringify(tidPart) + ";const list=[];for(const A of ATTRS){for(const e of root.querySelectorAll('['+A+']'))list.push({A:A,e:e});}const hit=list.find((o)=>(o.e.getAttribute(o.A)||'').includes(W)||((o.e.innerText||'').trim()&&o.e.innerText.trim().length<30&&(o.e.innerText||'').includes(W)));if(!hit)return JSON.stringify({ошибка:'нет управления',метки:list.map((o)=>o.e.getAttribute(o.A))});hit.e.scrollIntoView({block:'center'});const r=hit.e.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),элемент:hit.e.tagName,метка:hit.e.getAttribute(hit.A)})})()");
      if (!hit) throw new Error('карточка потерялась при наведении');
      if (hit.ошибка) throw new Error(`в карточке «${want}» нет управления «${tidPart}»: ${JSON.stringify(hit.метки)}`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
      await sleep(400);
      console.log(`клик по ${hit.элемент} ${hit.метка || ''} в карточке «${want}»: ${card.текст}`);
    } finally {
      ws.close();
    }
    return;
  }
  if (cmd === 'scrape') {
    // Якорь строки списка всегда называют: у своего приложения он свой и берётся из его подключения.
    const anchor = rest[0];
    if (!anchor) throw new Error('scrape: нужен регулярный якорь строки списка, например "<название строки>\\s+\\d"');
    const value = await evaluate(target.webSocketDebuggerUrl, extractExpression(anchor, opts.budget, markerRegExp(), TID_ATTRS, opts.href), opts.budget + 2000);
    console.log(typeof value === 'string' ? value : JSON.stringify(value));
    return;
  }
  if (cmd === 'text') {
    const value = (await evaluate(target.webSocketDebuggerUrl, 'document.body?document.body.innerText:""')) || '';
    const limit = Number(rest[0]) || 4000;
    console.log(`URL: ${target.url}\nЗАГОЛОВОК: ${target.title}\nДЛИНА ТЕКСТА: ${value.length}\n---\n${value.slice(0, limit)}`);
    return;
  }
  if (cmd === 'eval') {
    console.log(JSON.stringify(await evaluate(target.webSocketDebuggerUrl, rest.join(' ')), null, 2));
    return;
  }
  throw new Error(`неизвестная команда: ${cmd}`);
})().then(() => finish(0), (err) => {
  console.error('ОШИБКА: ' + err.message);
  finish(1);
});
