'use strict';
// Разбор вывода клиента `mcp list`: своего файла клиента здесь не читаем, только его печатный ответ.
// У локального сервера адреса точки доступа в выводе нет (значения env не печатаются), поэтому
// пустой адрес остаётся пустым и совпадением не считается: адрес того же имени добавляет
// сверка access из переменных env вида _URL (см. integrations/client-settings.js).
// Форма строки клиента: `✓ <имя>: <команда или адрес> (<транспорт>) - <состояние>`;
// знак перед именем бывает цветным, поэтому escape-последовательности снимаются до разбора.
const ANSI=/\u001b\[[0-9;]*m/g;
// Адрес из строки клиента печатается и сохраняется так же, как адрес из файла настроек: он
// проходит ту же очистку от userinfo и запроса (см. integrations/client-settings.js).
const {safeUrl}=require('./client-settings');
function parse(text){
 const servers=[],unknown=[],unknownNames=new Set(),states=new Map();
 let current=null;
 for(const raw of String(text||'').split(/\r?\n/)){
  const line=raw.replace(ANSI,'').trimEnd();
  if(!line.trim())continue;
  const head=line.match(/^\s*([✓✗✔✘√×●])\s*([A-Za-z0-9][A-Za-z0-9._-]*):\s+(.*)$/);
  if(!head){
   // Only an explicit URL continuation belongs to the preceding server. A new
   // or unknown status row must never donate its endpoint to another name.
   const address=line.match(/^\s+(?:(?:url|address|адрес)\s*:\s*)?(https?:\/\/[^\s,;)]+)\s*$/i);
   // Строка с незнакомым маркером может стать пояснением предыдущего сервера.
   // Сохраняем имя для сверки, не присваивая ему адрес или состояние.
   const count=current&&/^\s{2,}tools:\s*\d+\s*$/i.test(line);
   if(!address&&!count){
    const named=line.match(/^\s*(?:[^\p{L}\p{N}\s]+\s*)?([A-Za-z0-9][A-Za-z0-9._-]*)/u);
    if(named)unknownNames.add(named[1]);
   }
   if(current&&address&&!current.url)current.url=safeUrl(address[1]);
   else if(current&&/^(?:\s{2,}[\wа-яё]|[-•]\s+)/iu.test(line))current.detail=(current.detail||'')+scrub(line).trim()+' ';
   else {current=null;unknown.push(scrub(line).trim());}
   continue;
  }
  const [,mark,name,rest]=head;
  const url=rest.match(/https?:\/\/[^\s,;)]+/i);
  const transport=rest.match(/\(([a-z-]+)\)/i);
  const status=rest.split(/\s-\s/).pop();
  const state=/^[✗✘×]$/.test(mark)?'failed':mark==='●'&&!/pending approval/i.test(status)?null:stateOf(status);
  // При противоречивых статусах выбор первой строки зависел бы от порядка вывода.
  if(!state||(states.has(name)&&states.get(name)!==state))unknownNames.add(name);
  states.set(name,state);
  current={name,url:url?safeUrl(url[0]):null,script:scriptOf(rest),transport:transport?transport[1]:null,state,line:scrub(line).trim()};
  servers.push(current);
 }
 return {servers,unknown,unknownNames};
}
// Сохраняемые строки вывода клиента (сырая строка, подробности, неразобранное) тоже чистятся:
// значение, записанное прямо в адрес, не должно вернуться в отчёт через них.
function scrub(text){return String(text||'').replace(/https?:\/\/\S+/gi,item=>safeUrl(item));}
// Точкой доступа локального сервера служит файл запуска из той же строки клиента
// (`node <путь>/index.js`); сверяется он по пути внутри .gigacode/mcp, а не по каталогу-родителю.
function scriptOf(rest){
 const file=String(rest||'').match(/([^\s"']+\.(?:js|mjs|cjs))/i);
 return file?file[1]:null;
}
function stateOf(text){
 const value=String(text||'').trim().toLowerCase().replace(/^подключение\s*:\s*/,'');
 if(/^pending approval$/.test(value))return 'pending-approval';
 if(/\b(failed|error|disconnected|not connected|not ready|timed out)\b|ошибк|не удалось|не подключ|отключ/.test(value))return 'failed';
 if(/^(?:недоступ(?:ен|на|но|ны)|не\s+готов(?:а|о|ы)?)(?=$|[\s:.,(])/.test(value))return 'failed';
 if(/^(?:connected|ready|ok|подключ[её]н(?:а|о|ы)?|готов(?:а|о|ы)?)(?:\s+\(\d+ tools?\))?$/.test(value))return 'ready';
 return null;
}
function byName(result){
 const map=new Map();
 for(const server of result.servers){
  if(map.has(server.name))continue;
  map.set(server.name,result.unknownNames?.has(server.name)?{...server,state:null}:server);
 }
 return map;
}
module.exports={parse,byName};
