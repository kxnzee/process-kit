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
 const servers=[],unknown=[];
 for(const raw of String(text||'').split(/\r?\n/)){
  const line=raw.replace(ANSI,'').replace(/\s+$/,'');
  if(!line.trim())continue;
  // Знак состояния у клиента свой: ✓ подключён, ✗ не поднялся. Имя идёт сразу за ним.
  const head=line.match(/^\s*(\S+)?\s*([A-Za-z0-9][A-Za-z0-9._-]*):\s+(.*)$/);
  if(!head||!/^[✓✗✔✘√×]$/.test(head[1]||'')||/^configured/i.test(line.trim())){
   const url=line.match(/https?:\/\/[^\s,;)]+/i);
   if(url&&servers.length)servers[servers.length-1].url=safeUrl(url[0]);
   else if(/^[-•]\s*\S/.test(line)||/^\s{2,}\S/.test(line)){if(servers.length)servers[servers.length-1].detail=(servers[servers.length-1].detail||'')+scrub(line).trim()+' ';}
   else unknown.push(scrub(line).trim());
   continue;
  }
  const name=head[2],rest=head[3]||'';
  const url=rest.match(/https?:\/\/[^\s,;)]+/i);
  const transport=rest.match(/\(([a-z-]+)\)/i);
  servers.push({name,url:url?safeUrl(url[0]):null,script:scriptOf(rest),transport:transport?transport[1]:null,state:/^[✗✘×]$/.test(head[1])?'failed':stateOf(rest.split(/\s-\s/).pop()),line:scrub(line).trim()});
 }
 return {servers,unknown};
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
 if(/\b(failed|error|disconnected|not connected|not ready|timed out)\b|ошибк|не удалось|не подключ|отключ/.test(value))return 'failed';
 if(/^(?:недоступ(?:ен|на|но|ны)|не\s+готов(?:а|о|ы)?)(?=$|[\s:.,(])/.test(value))return 'failed';
 if(/^(?:connected|ready|ok|подключ[её]н(?:а|о|ы)?|готов(?:а|о|ы)?)(?:\s+\(\d+ tools?\))?$/.test(value))return 'ready';
 return null;
}
function byName(result){
 const map=new Map();
 for(const server of result.servers)if(!map.has(server.name))map.set(server.name,server);
 return map;
}
module.exports={parse,byName};
