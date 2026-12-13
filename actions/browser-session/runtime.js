'use strict';
// Рантайм действия «подготовка подключения к браузеру»: форма адреса, честность состояния и демо-фикстура.
// Приложение здесь не называется: прогон сам говорит адрес страницы, подстроку, по которой узнаётся её
// вкладка, и — если знает — фразы признака завершённого сеанса этого приложения. Сам браузер поднимает и
// читает водитель scripts/browser-driver.js — исполнитель шага по ACTION.md; живых обращений из рантайма
// нет, поэтому demo не может случайно открыть браузер.
const fs = require('node:fs');

const { inside } = require('../../tools/lib/core/safe-path');
const { resource } = require('../../tools/lib/actions/action-support');

function hostOf(url) {
  try { return new URL(String(url)).host; } catch { return ''; }
}

// Подстрока, по которой вкладка узнаётся как вкладка приложения: её задаёт прогон, иначе — хост адреса.
// Для приложений с двумя формами адреса подстроку называют явно, чтобы вкладка нашлась на любой форме.
function appPartOf(params) {
  const part = String((params || {}).appPart || '').trim();
  return part || hostOf((params || {}).appUrl);
}

// Признак завершённого сеанса принадлежит приложению, а не способу доступа: прогон передаёт фразы своего
// баннера параметром sessionSigns. Без них поле `сеанс` обязано оставаться «не прочитан» — пустой ответ
// страницы ничего про сеанс не доказывает, а «работает» из головы появиться не может.
function signsOf(params) {
  const raw = (params || {}).sessionSigns;
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[;\n]/);
  return list.map((s) => String(s).trim()).filter(Boolean);
}

function check(ctx) {
  const p = ctx.params || {};
  const url = String(p.appUrl || '');
  if (!/^https:\/\/\S+$/.test(url)) {
    throw new Error(`appUrl: нужна страница вида https://<хост>/<путь>, получено «${url}»`);
  }
  if (!hostOf(url)) throw new Error(`appUrl: не читается хост адреса «${url}»`);
  if (p.appPart !== undefined && p.appPart !== '' && !String(p.appPart).trim()) {
    throw new Error('appPart: пустая подстрока не описывает вкладку приложения');
  }
  if (p.sessionSigns !== undefined && p.sessionSigns !== '' && !signsOf(p).length) {
    throw new Error('sessionSigns: значение есть, узнаваемой фразы в нём нет');
  }
  if (ctx.mode === 'demo') {
    if (!p.dataFile) throw new Error('Для demo нужен dataFile с состоянием подключения');
    resource(ctx.cwd, ctx.processName, p.dataFile);
  } else if (p.dataFile) throw new Error('dataFile допустим только для demo');
}

function fixture(ctx) {
  const value = JSON.parse(fs.readFileSync(inside(ctx.cwd, ctx.params.dataFile), 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Фикстура demo должна быть объектом состояния подключения');
  return value;
}

// Главное правило честности: про состояние страницы можно утверждать только то, что действительно
// прочитано. Порт не отвечает — видимость и сеанс остаются непрочитанными с основанием. То же про сеанс
// приложения без переданного признака: «работает» там появиться не может.
function validateState(value, ctx) {
  const requested = hostOf(ctx.params.appUrl);
  const part = appPartOf(ctx.params);
  const marked = signsOf(ctx.params).length > 0;
  if (value.поднят === 'нет') {
    if (value.видимость !== 'не прочитана' || value.сеанс !== 'не прочитан') {
      throw new Error('порт не отвечает, поэтому видимость и сеанс не могли быть прочитаны');
    }
    if (!String(value.основание || '').trim()) throw new Error('нужно основание, почему порт не отвечает');
  }
  if (!marked && value.сеанс === 'работает') {
    throw new Error(`сеанс «работает» заявлен без признака: для «${part}» прогон не передал фразы завершённого сеанса`);
  }
  if (value.готовоКЧтению === 'нет' && !String(value.основание || '').trim()) {
    throw new Error('подключение не готово без основания — такой итог нельзя сохранить молча');
  }
  if (value.готовоКЧтению === 'да') {
    if (value.поднят !== 'да') throw new Error('«готово к чтению» при неподнятом порте');
    if (value.видимость !== 'visible') throw new Error(`«готово к чтению» при видимости «${value.видимость}»: скрытая страница недоописывает списки`);
    if (marked && value.сеанс !== 'работает') throw new Error(`«готово к чтению» при сеансе «${value.сеанс}»`);
    if (!String(value.url || '').includes(part)) throw new Error(`вкладка «${value.url}» не относится к приложению «${part}»`);
    if (value.рабочийХост !== requested) {
      throw new Error(`человек работает на «${value.рабочийХост}», а прогон просит «${requested}»: у форм адреса разные сессии входа, переключать их молча нельзя`);
    }
    if (!marked && !String(value.основание || '').trim()) {
      throw new Error(`для «${part}» нужно основание, чем подтверждена живость страницы: признак сеанса прогоном не передан`);
    }
  }
}

module.exports = {
  dependencies(ctx) { check(ctx); return ctx.mode === 'demo' ? [ctx.params.dataFile] : []; },
  prepare(ctx) {
    check(ctx);
    if (!['live', 'demo'].includes(ctx.mode)) throw new Error('Состояние подключения читают только в live или demo');
    return ctx.params;
  },
  canExecute(ctx) { return ctx.mode === 'demo'; },
  execute(ctx) { return fixture(ctx); },
  normalize(ctx) { return ctx.mode === 'demo' ? { ...ctx.value, demo: 'ДАННЫЕ ДЕМО' } : ctx.value; },
  validate(ctx) {
    const { loadContract, validateValue } = require('../../tools/lib/contracts/value-contract');
    validateValue(loadContract(ctx.cwd, `actions/${ctx.actionName}/contracts/session.json`), ctx.value);
    validateState(ctx.value, ctx);
    if (ctx.mode === 'demo') {
      const expected = { ...fixture(ctx), demo: 'ДАННЫЕ ДЕМО' };
      if (JSON.stringify(ctx.value) !== JSON.stringify(expected)) throw new Error('Результат demo не совпадает с выбранной фикстурой');
    } else if (ctx.value.demo !== undefined) throw new Error('Маркировка demo допустима только для demo');
  },
  // Общие помощники для исполнителя шага: одна трактовка адреса, подстроки и признаков сеанса на действие.
  hostOf, appPartOf, signsOf
};
