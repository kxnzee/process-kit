'use strict';
// Имена ключей доступа: ссылки $secret: из объявлений поставки и печатный список ключей клиента
// (`gigacode mcp list-secrets`). Значения не читаются нигде: в вывод сверки попадают только имена,
// объявленные в проектных настройках, — строки вывода клиента в сводку не переносятся, потому что
// в них бывает записано значение, а не имя.
const ANSI=/\u001b\[[0-9;]*m/g;
const KEY=/[\w-]+(?:\.[\w-]+)*\/[\w.-]+/g;
// Форма ссылки из .gigacode/settings.json: `$secret:<имя>/<ключ>`, иногда внутри заголовка
// (`Bearer $secret:rk-onework/Authorization`), поэтому ищется в подстроке, а не вся строка.
function refsOf(section){
 const ref=/\$secret:([\w.-]+\/[\w.-]+)/g,found=new Set(),visited=new Set();
 const walk=value=>{
  if(typeof value==='string'){for(const hit of value.matchAll(ref))found.add(hit[1]);return;}
  if(!value||typeof value!=='object'||visited.has(value))return;
  visited.add(value);
  for(const item of Object.values(value))walk(item);
 };
 walk(section);
 return [...found];
}
// Разбор списка ключей клиента. Форма печати заранее неизвестна и меняется между сборками,
// поэтому признаётся только пара `<имя>/<ключ>`; остальное считается счётчиками, а не содержимым.
// Строки без имени (`[REDACTED]`, `***`) помечаются особо: при них отсутствие ключа в списке
// ничего не доказывает, и вердикт «не заведено» выдавать нельзя.
function parse(text){
 const keys=new Set();
 let unnamed=0,unknown=0;
 for(const raw of String(text||'').split(/\r?\n/)){
  const line=raw.replace(ANSI,'').trim();
  if(!line)continue;
  if(/\[REDACTED\]|\*{3,}/i.test(line)){unnamed++;continue;}
  const hits=line.match(KEY);
  if(!hits){unknown++;continue;}
  for(const hit of hits)keys.add(hit);
 }
 return {keys,unnamed,unknown};
}
// Ищутся только объявленные поставкой имена: лишние ключи человека называются числом и не
// печатаются, иначе личная настройка уехала бы в отчёт по копии.
function compare(expected,parsed){
 const found=expected.filter(name=>parsed.keys.has(name));
 const usable=parsed.keys.size>0&&parsed.unnamed===0;
 return {
  declared:expected.length,
  found,
  missing:expected.filter(name=>!parsed.keys.has(name)),
  usable,
  unnamed:parsed.unnamed,
  listed:parsed.keys.size,
  clientOnly:Math.max(0,parsed.keys.size-found.length),
  unknownLines:parsed.unknown
 };
}
module.exports={refsOf,parse,compare};
