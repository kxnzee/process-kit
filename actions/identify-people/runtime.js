'use strict';
// Рантайм действия identify-people: проверка входов, demo по фикстуре и независимая
// проверка сохранённого опознания. Живых обращений здесь нет — поиск по переписке
// и справочнику выполняет исполнитель шага руками по ACTION.md, рантайм верит только
// сохранённому артефакту с доказательствами.
const fs = require('node:fs');
const { inside } = require('../../tools/lib/core/safe-path');
const { resource } = require('../../tools/lib/actions/action-support');
const { loadContract, validateValue } = require('../../tools/lib/contracts/value-contract');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+$/;
const SOURCES = ['переписка', 'справочник', 'человек'];

function norm(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}
function strings(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[;\n]/);
  const out = list.map((one) => String(one || '').trim()).filter(Boolean);
  const seen = new Set();
  for (const one of out) {
    if (seen.has(norm(one))) throw new Error(`participants: «${one}» встречается дважды — список должен быть без повторов`);
    seen.add(norm(one));
  }
  return out;
}
function check(ctx) {
  const p = ctx.params || {};
  if (!strings(p.participants).length) throw new Error('participants: пустой список людей — опознавать некого');
  if (p.peopleFile) resource(ctx.cwd, ctx.processName, p.peopleFile);
  if (ctx.mode === 'demo') {
    if (!p.dataFile) throw new Error('Для demo нужен dataFile с фикстурой опознания');
    resource(ctx.cwd, ctx.processName, p.dataFile);
  } else if (p.dataFile) throw new Error('dataFile допустим только для demo');
}
function fixture(ctx) {
  const value = JSON.parse(fs.readFileSync(inside(ctx.cwd, ctx.params.dataFile), 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Фикстура demo должна быть объектом опознания');
  return value;
}
function checkEvidence(one) {
  const where = `опознаны: «${one.запрошен}»`;
  const ev = one.доказательство;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) throw new Error(`${where}: доказательство отсутствует`);
  if (one.источник === 'переписка') {
    if (!Array.isArray(ev.письма) || !ev.письма.length) throw new Error(`${where}: источник «переписка» без списка писем — запишите найденные письма (номер, тема, дата)`);
    for (const m of ev.письма) {
      if (!m || String(m.номер ?? '').trim() === '' || !String(m.тема || '').trim()) throw new Error(`${where}: письмо доказательства без номера или темы`);
      if (!DATE.test(String(m.дата))) throw new Error(`${where}: письмо доказательства без даты YYYY-MM-DD`);
    }
  }
  if (one.источник === 'справочник') {
    if (String(ev.запрос || '').trim().length < 3) throw new Error(`${where}: источник «справочник» без запроса — справочник опознаёт запросом по полному ФИО или адресу`);
    if (!String(ev.ответ || '').trim()) throw new Error(`${where}: источник «справочник» без ответа справочника`);
  }
  if (one.источник === 'человек') {
    if (!String(ev.запись || '').trim()) throw new Error(`${where}: источник «человек» без записи слов человека — адрес этого источника называет только человек`);
  }
}
function validateEntries(value, ctx) {
  const asked = strings(ctx.params.participants);
  const askedNorm = asked.map(norm).sort();
  const listNorm = (Array.isArray(value.запрошены) ? value.запрошены : []).map(norm).sort();
  if (JSON.stringify(askedNorm) !== JSON.stringify(listNorm)) {
    throw new Error('запрошены артефакта не совпадают с participants прогона — опознание обязано идти по списку человека');
  }
  const cover = new Map();
  for (const one of value.опознаны) {
    const key = norm(one.запрошен);
    if (cover.has(key)) throw new Error(`опознаны: «${one.запрошен}» встречается дважды`);
    if (!EMAIL.test(String(one.email || ''))) throw new Error(`опознаны: «${one.запрошен}» — адрес «${one.email}» непригоден для отправки`);
    if (!SOURCES.includes(one.источник)) throw new Error(`опознаны: «${one.запрошен}» — источник «${one.источник}», нужен ${SOURCES.join(', ')}`);
    checkEvidence(one);
    cover.set(key, 'опознан');
  }
  for (const one of value.неОпознаны) {
    const key = norm(one.запрошено);
    if (cover.has(key)) throw new Error(`неОпознаны: «${one.запрошено}» уже опознан — один человек получает одну запись`);
    if (one.проверено?.переписка !== true) {
      throw new Error(`неОпознаны: «${one.запрошено}» без поиска по переписке — справочник подключают только после неё, а вопрос человеку ставят только по обоим источникам`);
    }
    if (!String(one.почему || '').trim()) throw new Error(`неОпознаны: «${one.запрошено}» без объяснения`);
    cover.set(key, 'не опознан');
  }
  for (const one of asked) {
    if (!cover.has(norm(one))) throw new Error(`«${one}» нет ни в опознанных, ни в неопознанных — артефакт обязан объяснить судьбу каждой строки человека`);
  }
}
module.exports = {
  dependencies(ctx) { check(ctx); return ctx.mode === 'demo' ? [ctx.params.dataFile] : []; },
  prepare(ctx) { check(ctx); if (!['live', 'demo'].includes(ctx.mode)) throw new Error('Опознание доступно только в live или demo'); return ctx.params; },
  canExecute(ctx) { return ctx.mode === 'demo'; },
  execute(ctx) { return fixture(ctx); },
  normalize(ctx) { return ctx.mode === 'demo' ? { ...ctx.value, demo: 'ДАННЫЕ ДЕМО' } : ctx.value; },
  validate(ctx) {
    validateValue(loadContract(ctx.cwd, `actions/${ctx.actionName}/contracts/identified.json`), ctx.value);
    validateEntries(ctx.value, ctx);
    if (ctx.mode === 'demo') {
      const expected = { ...fixture(ctx), demo: 'ДАННЫЕ ДЕМО' };
      if (JSON.stringify(ctx.value) !== JSON.stringify(expected)) throw new Error('Результат demo не совпадает с выбранной фикстурой');
    } else if (ctx.value.demo !== undefined) throw new Error('Маркировка demo допустима только для demo');
  },
  norm, strings
};
