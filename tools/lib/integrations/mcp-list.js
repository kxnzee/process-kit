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
 let current=null,lineNumber=0;
 for(const raw of String(text||'').split(/\r?\n/)){
  lineNumber++;
  const line=raw.replace(ANSI,'').trimEnd();
  if(!line.trim())continue;
  const head=line.match(/^\s*([✓✗✔✘√×●])\s*([A-Za-z0-9][A-Za-z0-9._-]*):\s+(.*)$/);
  if(!head){
   // Only an explicit URL continuation belongs to the preceding server. A new
   // or unknown status row must never donate its endpoint to another name.
   const address=line.match(/^\s+(?:(?:url|address|адрес)\s*:\s*)?(https?:\/\/[^\s,;)]+)\s*$/i);
   if(current&&address&&!current.url)current.url=safeUrl(address[1]);
   else if(!current||!/^(?:\s{2,}[\wа-яё]|[-•]\s+)/iu.test(line)){
    current=null;
    unknown.push(lineNumber);
   }
   continue;
  }
  const [,mark,name,rest]=head;
  const url=rest.match(/^https?:\/\/\S+/i);
  const transport=rest.match(/\(([a-z-]+)\)/i);
  const status=rest.split(/\s-\s/).pop();
  const state=/^[✗✘×]$/.test(mark)?'failed':mark==='●'&&!/pending approval/i.test(status)?null:stateOf(status);
  current={name,url:url?safeUrl(url[0]):null,script:scriptOf(rest),transport:transport?transport[1].toLowerCase():null,state};
  servers.push(current);
 }
 return {servers,unknown};
}
// Точкой доступа локального сервера служит файл запуска из той же строки клиента
// (`node <путь>/index.js`); сверяется он по пути внутри .gigacode/mcp, а не по каталогу-родителю.
function scriptOf(rest){
 const value=rest.replace(/\\/g,'/');
 // Служебный путь нужен для сверки с профилем. В отчёт попадают только пути поставки.
 const script=value.match(/^node(?:\.exe)?\s+["']?([^\s"']+\.[cm]?js)(?=["'\s]|$)/i);
 return script?.[1]||value.match(/(?:^|[\s/])(\.gigacode\/mcp\/[a-z0-9-]+\/dist\/index\.js)(?=\s|$)/i)?.[1]||null;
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
  const previous=map.get(server.name);
  if(!previous)map.set(server.name,server);
  else if(previous.state!==server.state||previous.url!==server.url||previous.script!==server.script||previous.transport!==server.transport)
   map.set(server.name,{...previous,state:null});
 }
 return map;
}
module.exports={parse,byName};
