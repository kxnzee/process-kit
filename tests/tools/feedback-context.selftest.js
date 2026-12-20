'use strict';
// Срез состояния копии (`copy-state`) проверяется без живого клиента: разбор журнала, счётчики,
// пределы и разбор аргументов команды — то, на чём держится публикуемый снимок.
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { path, source, tmp, assert, check, close } = require('../fixture')({ prefix: 'rk-feedback-context-' });
const context = require(path.join(source, 'tools/lib/integrations/feedback-context.js'));
const { line } = require(path.join(source, 'tools/lib/core/sanitize.js'));
const { dialogue, failures, WORDS, LIMITS, branchKind } = context;

const RUN = '2020-01-05_beta';
const row = extra => JSON.stringify({ sessionId: 'S', uuid: 'u' + Math.random(), ...extra });
const human = text => row({ type: 'user', provenance: 'real_user', message: { role: 'user', parts: [{ text }] } });
const foreign = text => JSON.stringify({ sessionId: 'OTHER', uuid: 'f', type: 'user', provenance: 'real_user',
  message: { role: 'user', parts: [{ text }] } });
const assistant = text => row({ type: 'user', message: { role: 'assistant', parts: [{ text }] } });
const toolAnswer = text => row({ type: 'assistant', message: { role: 'model',
  parts: [{ functionResponse: { name: 'read_file', response: { output: text } } }] } });
const toolCall = args => row({ type: 'assistant', message: { role: 'model', parts: [{ functionCall: { name: 'run', args } }] } });
const failed = status => row({ type: 'assistant', message: { role: 'model', parts: [] }, toolCallResult: { status } });
const versioned = version => row({ type: 'assistant', version, message: { role: 'model', parts: [{ text: 'ок' }] } });
const buffer = rows => Buffer.from(rows.join('\n') + '\n', 'utf8');

check('репликой человека считается та же запись, что у подтверждения отправки', () => {
  const bound = dialogue(buffer([human('упало'), foreign('чужая сессия'), assistant('не человек')]), { session: 'S' });
  assert.equal(bound.sessionBound, true);
  assert.equal(bound.human, 1);
  const unbound = dialogue(buffer([human('упало'), foreign('чужая сессия')]), {});
  assert.equal(unbound.sessionBound, false);
});

check('счётчики журнала живут на Map и не портятся ключом из протоотипа', () => {
  const facts = dialogue(buffer([failed('constructor'), failed('__proto__'), failed('error')]), { session: 'S' });
  assert.equal(typeof failures(facts.statuses), 'number');
  assert.ok(!String(failures(facts.statuses)).includes('function Object'));
  assert.equal(facts.statuses.get('constructor'), 1);
});

check('кандидатом запуска становится только названное, а не любой текст журнала', () => {
  const facts = dialogue(buffer([human('просто упало'), toolAnswer('карточка outputs/' + RUN),
    toolCall({ output: 'outputs/2020-07-07_named' })]), { session: 'S' });
  assert.deepEqual([...facts.mentioned].sort(), ['2020-01-05_beta', '2020-07-07_named']);
  assert.deepEqual([...facts.named], ['2020-07-07_named']);
});

check('версией клиента считается значение в конце журнала', () => {
  const facts = dialogue(buffer([versioned('1.0.0'), versioned('1.4.2'), versioned('1.5.0')]), { session: 'S' });
  assert.deepEqual(facts.versions, ['1.0.0', '1.4.2', '1.5.0']);
  assert.equal(facts.lastVersion, '1.5.0');
});

check('разделитель строк из журнала не разрывает однострочный факт', () => {
  const lineText = line('хост\u2028сервер\u2029 и \u0007 путь', 40);
  assert.ok(!lineText.includes('\n') && !/[\u2028\u2029\u0000-\u001f\u007f]/.test(lineText), lineText);
  assert.equal(line('длинный факт'.repeat(30), 12).length, 12);
});

check('словари перевода не содержат мёртвых ключей и печатают человеческие слова', () => {
  for (const [name, map] of Object.entries(WORDS)) {
    assert.ok(!Object.hasOwn(map, 'my'), name + ': ключ my мёртв — производитель его не выдаёт');
    for (const [key, value] of Object.entries(map)) assert.notEqual(value, key, name + '.' + key);
  }
  // Значение производителя веток обязано иметь пару, иначе личная копия печатает сырой токен.
  assert.ok(Object.values(WORDS).some(map => map.personal && map.personal !== 'personal'));
  const personal = branchKind('my');
  assert.ok(personal && personal !== 'my', 'ветка my обязана читаться по-человечески, а не токеном');
  assert.equal(branchKind(null), 'не определена');
});

check('пределы среза зафиксированы числами, на которые ссылается справочник', () => {
  // Справочник отзыва объявляет «8 КиБ на текст человека» и «16 КиБ на снимок состояния»: числа обязаны
  // совпадать, иначе правка константы разъедет текст и код молча.
  assert.equal(LIMITS.note, 8 * 1024);
  assert.equal(LIMITS.body, 16 * 1024);
  assert.ok(LIMITS.note < LIMITS.body, 'сообщение коммита = текст человека + срез');
});

check('разбор аргументов принимает флаги в любом порядке, как их обещает справка', () => {
  for (const args of [['--event', '2026-12-18 10:00'], ['--event', '2026-12-18 10:00', '--live'],
    ['--live', '--event', '2026-12-18 10:00']]) {
    const parsed = context.parseCliArgs(args);
    assert.equal(parsed.ok, true, args.join(' ') + ': ' + parsed.problem);
    assert.equal(parsed.event, '2026-12-18 10:00', args.join(' '));
    assert.equal(parsed.live, args.includes('--live'), args.join(' '));
  }
  assert.equal(context.parseCliArgs([]).event, null);
  // Живой обход здесь не запускается: он стоит десятки секунд, а проверяется только разбор.
  for (const args of [['--event'], ['--event', '--live'], ['--live', '--event'], ['лишняя строка'],
    ['--event', '2026-12-18 10:00', '--неизвестно'], ['--event', 'A', '--event', 'B']]) {
    assert.equal(context.parseCliArgs(args).ok, false, args.join(' '));
  }
});

check('команда отвергает флаг без значения и посторонние аргументы', () => {
  const kit = path.join(source, 'tools/kit.js');
  // Вызов из tools/: корень копии обязан определяться по репозиторию, а не по рабочему каталогу.
  for (const args of [['--event'], ['--event', '--live'], ['лишняя строка']]) {
    const run = spawnSync(process.execPath, [kit, 'copy-state', ...args], { cwd: path.join(source, 'tools'), encoding: 'utf8' });
    assert.notEqual(run.status, 0, args.join(' ') + '\n' + run.stdout + run.stderr);
    assert.match(run.stdout + run.stderr, /--event|аргумент/i, args.join(' '));
  }
});

check('команда вне рабочего дерева Git отказывает текстом, а не стек-трейсом', () => {
  const kit = path.join(source, 'tools/kit.js');
  const plain = path.join(tmp, 'not-a-copy');
  fs.mkdirSync(plain, { recursive: true });
  const run = spawnSync(process.execPath, [kit, 'copy-state'], { cwd: plain, encoding: 'utf8' });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout + run.stderr, /Срез состояния не собран/, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout + run.stderr, /node:internal|Error: Command failed/, run.stdout + run.stderr);
});

check('источник времени события называется тем, чем он является', () => {
  assert.match(context.eventBoundary('journal'), /взято из последней реплики человека$/);
  const external = context.eventBoundary('cli');
  assert.match(external, /передано человеком при вызове copy-state --event/);
  assert.doesNotMatch(external, /взято из последней реплики/, external);
  // Команда набора журнал не открывает, поэтому в её выводе звучит только внешняя формулировка.
  const copy = path.join(tmp, 'work-copy');
  fs.mkdirSync(path.join(copy, 'config'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'config/default.json'), '{}\n');
  spawnSync('git', ['init', '-q'], { cwd: copy });
  const run = spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'copy-state', '--event', '2026-12-18 10:00'],
    { cwd: copy, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /передано человеком при вызове copy-state --event/, run.stdout.slice(0, 800));
  assert.doesNotMatch(run.stdout, /время события взято из последней реплики/, run.stdout.slice(0, 800));
  // Команда называется всегда: без неё отзыв личной копии и отзыв командной работы неотличимы.
  // В копии без личных настроек допустима только форма «не определена» с причиной.
  assert.match(run.stdout, /"Команда: /, run.stdout);
});

check('разбор журнала принимает и его байты, и строку', () => {
  const text = buffer([human('упало'), toolCall({ output: 'outputs/2020-07-07_named' })]).toString('utf8');
  for (const input of [text, Buffer.from(text, 'utf8')]) {
    const facts = dialogue(input, { session: 'S' });
    assert.equal(facts.human, 1);
    assert.deepEqual([...facts.named], ['2020-07-07_named']);
  }
});

check('словари перевода покрывают причины, которые действительно возвращают производители', () => {
  // Неизвестное значение печатается как есть, то есть сырым токеном уходит в публикуемый комментарий,
  // поэтому полнота сверяется с фактическим множеством значений производителя.
  const clientCli = require(path.join(source, 'tools/lib/integrations/client-cli.js'));
  for (const reason of Object.keys(clientCli.REASONS)) {
    assert.ok(Object.hasOwn(WORDS.LISTING_WORD, reason), 'LISTING_WORD не знает причину клиента: ' + reason);
  }
  // Причины, которые добавляет сама проверка серверов доступа, тоже обязаны быть переведены.
  for (const own of ['budget-exhausted', 'saved-output-unreadable', 'list-timeout', 'list-failed']) {
    assert.ok(Object.hasOwn(WORDS.LISTING_WORD, own), 'LISTING_WORD не хватает причины: ' + own);
  }
});

close();
