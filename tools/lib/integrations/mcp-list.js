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
// Учитываем все адреса в записи, в том числе вынесенные на следующие строки.
function addAddress(server,address,ambiguous=false){
 const url=safeUrl(address);
 if(ambiguous||server.conflictingUrls||(server.url&&server.url!==url)){
  server.conflictingUrls??=new Set();
  server.conflictingUrls.add(url);
 }else server.url=url;
}
// Пунктуация внутри пути значима. Разделитель отделяет только следующий явный URL.
const URL_TOKEN=/https?:\/\/\S+?(?=[,;)]\s*https?:\/\/|["'](?=[\s,;)]|$)|\s|$)/gi;
function addAddresses(server,text,ambiguous=false){
 for(const match of text.matchAll(URL_TOKEN)){
  // Второй адрес внутри одного токена нельзя выводить как часть пути первого.
  const parts=match[0].split(/(?=https?:\/\/)/i);
  for(const part of parts)addAddress(server,part,ambiguous||parts.length>1);
 }
}
function transportOf(name){
 const value=name?.toLowerCase();
 return value==='streamablehttp'?'streamable-http':value||null;
}
function isRemote(name){return ['http','sse','streamable-http'].includes(transportOf(name));}
function parse(text){
 const servers=[],unknown=[],unknownNames=new Set(),uncertain=[];
 let current=null,unclearRow=null,lineNumber=0;
 function recordTransport(transport){
  if(!transport)return;
  if(current.transport&&current.transport!==transport)unknownNames.add(current.name);
  current.transport=transport;
 }
 for(const raw of String(text||'').split(/\r?\n/)){
  lineNumber++;
  const line=raw.replace(ANSI,'').trimEnd();
  if(!line.trim()||(!current&&!unclearRow&&line.trim()==='Configured MCP servers:'))continue;
  // Маркеров может быть несколько. Доверяем статусу только при одном штатном знаке.
  const row=line.match(/^([^\p{L}\p{N}_]*)([\p{L}\p{N}_][\p{L}\p{N}._-]*)(.*)$/su);
  const mark=row?.[1].trim(),name=row?.[2],rest=row?.[3].match(/^:\s+(\S.*)$/s)?.[1];
  if(!rest||!/^[✓✗✔✘√×●]$/.test(mark)){
   // Явные подробности не прерывают запись. После неизвестной строки принадлежность
   // следующего адреса неясна, поэтому он не должен участвовать в автопривязке.
   const address=line.match(/^\s*(?:[•*-]\s+)?(?:(url|httpUrl|address|адрес)\s*:\s*|(?=["']?https?:\/\/))(.*)$/i);
   if(address){
    const [,field,value]=address;
    const point=value.match(/^(["']?)(https?:\/\/[^\s"']+)\1(?:\s+\(([a-z-]+)\))?$/i);
    const invalid=!point||(point[3]&&!isRemote(point[3]));
    // Вместо продолжения это может быть строка статуса сервера с именем url или address.
    if(field&&invalid)unknownNames.add(field);
    if(unclearRow){
     addAddresses(unclearRow,line,true);
     if(unclearRow.conflictingUrls&&uncertain.at(-1)!==unclearRow)uncertain.push(unclearRow);
    }else if(current){
     if(!invalid)recordTransport(transportOf(point[3]));
     addAddresses(current,line,invalid);
    }
    if(current&&(invalid||unclearRow))unknownNames.add(current.name);
    if(current||unclearRow)continue;
   }
   const transport=transportOf(line.match(/^\s+transport:\s*(\S+)$/i)?.[1]);
   const detail=(current||unclearRow)&&(/^\s+tools:\s*\d+$/i.test(line)||transport==='stdio'||isRemote(transport));
   if(detail&&unclearRow)continue;
   if(detail){
    recordTransport(transport);
   }else{
    // У имени в настройках могут быть пробелы или начальная пунктуация.
    // Сохраняем полное имя после знака, не подтверждая запуск по такой строке.
    const header=line.split(':',1)[0].trim();
    const prefix=header.replace(/^[^\p{L}\p{N}_]*\s/u,'');
    const full=prefix.replace(/^[✓✗✔✘√×●•]+/u,'').trim();
    const label=full.split(/\s[-–—]\s/,1)[0].trim().replace(/\s[\[(][a-z-]+[\])]$/i,'').trim();
    const bare=rest&&/^(?:unknown|pending approval)$/i.test(rest);
    const named=!!((mark||bare)&&label&&(line.includes(':')||label!==full)&&!/[\[\]()]/.test(label));
    const exact=named&&(!rest||/^[.@-]/.test(label))?label:name;
    const command=/[=;&|<>]|\s--?[\w]/.test(full);
    // Парные кавычки могут оформлять имя в выводе клиента. Исходную метку тоже учитываем.
    const safeName=command?name:exact?.replace(/^(["'])(.+)\1$/u,'$2');
    if(safeName&&!address)unknownNames.add(safeName);
    if(!command&&full)unknownNames.add(full);
    if(!command&&label){
     unknownNames.add(label);
     const withoutStatus=label.replace(/\s(?:подключение|статус|status|connection)$/i,'').trim();
     if(withoutStatus)unknownNames.add(withoutStatus);
    }
    // Из нераспознанной строки берём только признаки возможного конфликта.
    if(named)current=null;
    unclearRow={name:safeName,named,lineNumber,script:scriptOf(rest||line)||null};
    addAddresses(unclearRow,line,true);
    if(named||unclearRow.script||unclearRow.conflictingUrls)uncertain.push(unclearRow);
   }
   // Содержание неизвестной строки может включать аргументы запуска и значения доступа.
   if(!detail&&!(current&&/^(?:\s{2,}[\wа-яё]|[-•]\s+)/iu.test(line)))unknown.push('строка '+lineNumber);
   continue;
  }
  unclearRow=null;
  const transport=rest.match(/(?:^|\s)\(([a-z-]+)\)(?=\s+-\s|$)/i);
  const status=rest.split(/\s-\s/).pop();
  let state=stateOf(status);
  if(/^[✗✘×]$/.test(mark)&&state!=='failed')state=null;
  if(mark==='●'&&state!=='pending-approval')state=null;
  const script=scriptOf(rest);
  // Явная команда запуска без распознанного скрипта не подтверждает скрипт профиля.
  const command=transport?.index>0&&transportOf(transport[1])==='stdio';
  if(script===false||(!script&&/^node(?:\.exe)?\s+/i.test(rest)))state=null;
  if(!state)unknownNames.add(name);
  current={name,url:null,script:script||null,transport:transportOf(transport?.[1]),state};
  if(command&&!script)current.unknownCommand=true;
  // URL в аргументах запуска stdio не является адресом транспорта.
  if(!command||/^https?:\/\//i.test(rest))addAddresses(current,rest);
  servers.push(current);
 }
 return {servers,unknown,unknownNames,uncertain};
}
// Точкой доступа локального сервера служит файл запуска из той же строки клиента
// (`node <путь>/index.js`); сверяется он по пути внутри .gigacode/mcp, а не по каталогу-родителю.
function scriptOf(rest){
 // В отчёт может попасть только путь. Составную команду и сомнительное расширение
 // считаем неопределённым запуском (false), отсутствие скрипта обозначаем null.
 // В пути поставки без кавычек известен конец аргумента перед (stdio).
 const bundled=normalize(rest).match(/^node\s+((?:[a-z]:)?\/[\p{L}\p{N}_. /-]+\/\.gigacode\/mcp\/[a-z0-9-]+\/dist\/index\.js)\s+\(stdio\)\s+-\s/iu);
 if(bundled&&bundled[1].includes(' ')&&!/\s-|\.[cm]?js\s/i.test(bundled[1]))return bundled[1];
 let previous=null,file=null;
 for(const token of String(rest||'').matchAll(/"([^"]*)"|'([^']*)'|[^\s"']+/g)){
  const arg=token[1]??token[2]??token[0];
  if(!/^https?:\/\//i.test(arg)&&/\.[cm]?js\b/i.test(arg)){
   if(file)return false;
   if(previous!==null&&!/(?:^|[/\\])node(?:\.exe)?$/i.test(previous))return false;
   if(!/\.[cm]?js$/i.test(arg)||/[?=;&|<>]|^-|^\w+:\/\/|\s--?[\w]/.test(arg))return false;
   file=arg;
  }
  previous=arg;
 }
 if(file&&/[;&|<>]/.test(rest))return false;
 return file;
}
function stateOf(text){
 const value=String(text||'').trim().toLowerCase().replace(/^подключение\s*:\s*/,'');
 if(/^pending approval$/.test(value))return 'pending-approval';
 if(/\b(failed|error|disconnected|not connected|not ready|timed out)\b|ошибк|не удалось|не подключ|отключ/.test(value))return 'failed';
 if(/^(?:недоступ(?:ен|на|но|ны)|не\s+готов(?:а|о|ы)?)(?=$|[\s:.,(])/.test(value))return 'failed';
 if(/^(?:connected|ready|ok|подключ[её]н(?:а|о|ы)?|готов(?:а|о|ы)?)(?:\s+\(\d+ tools?\))?$/.test(value))return 'ready';
 return null;
}
function relativeScript(file){
 const value=normalize(file);
 const at=value.lastIndexOf('.gigacode/mcp/');
 return at<0?value:value.slice(at);
}
function normalize(file){return String(file||'').replace(/\\/g,'/').replace(/^\.\//,'');}
function local(row){return !!row.script||row.transport==='stdio';}
function remote(row){return !!row.url||isRemote(row.transport);}
function transportMismatch(row,config){
 if(!row)return false;
 return (config.urlKey==='httpUrl'&&local(row))||(config.urlKey!=='httpUrl'&&!!config.script&&remote(row));
}
function scriptMismatch(row,config){
 return !!row?.script&&relativeScript(row.script)!==relativeScript(config.script);
}
function conflictingRows(a,b){
 if(a.state!==b.state)return true;
 if(a.transport&&b.transport&&a.transport!==b.transport)return true;
 if(b.script&&scriptMismatch(a,b))return true;
 if(a.url&&b.url&&a.url!==b.url)return true;
 return (local(a)&&remote(b))||(local(b)&&remote(a));
}
function byName(result,projectServers,external){
 const map=new Map();
 // Сопоставляем уже разобранные адреса, включая продолжения на следующей строке.
 for(const server of result.servers){
  const {name,url}=server,previous=map.get(name);
  const conflict=(local(server)&&remote(server))||(previous&&conflictingRows(previous,server));
  if(conflict||previous?.conflictingUrls||server.conflictingUrls){
   // Адреса нужны лишь для выявления неоднозначности. Ни один из них не выбираем.
   const conflictingUrls=previous?.conflictingUrls||new Set();
   if(previous?.url)conflictingUrls.add(previous.url);
   if(url)conflictingUrls.add(url);
   for(const address of server.conflictingUrls||[])conflictingUrls.add(address);
   map.set(name,{name,state:null,url:null,script:null,conflictingUrls});
   continue;
  }
  if(!previous)map.set(name,server);
  else map.set(name,{...previous,unknownCommand:previous.unknownCommand||server.unknownCommand,url:previous.url||url,script:previous.script||server.script,
   transport:previous.transport||server.transport});
 }
 for(const [name,server]of map){
  const project=projectServers?.get(name);
  // Ответ клиента не может подменить адрес или скрипт проектной секции.
  const mismatch=project&&(transportMismatch(server,project)||
   (server.url&&!project.urls.includes(server.url))||
   scriptMismatch(server,project));
  if(mismatch){
   map.set(name,{name,state:null,url:null,script:null,conflictingUrls:new Set(server.url?[server.url]:[])});
  }else if(server.unknownCommand&&(!external?.has(name)||project||server.script)){
   // Для уже привязанного внешнего сервера достаточно статуса клиента.
   // Неизвестная команда не подтверждает совпадение при выборе замены.
   map.set(name,{...server,state:null});
  }else if(result.unknownNames?.has(name)||(server.state==='pending-approval'&&projectServers&&!project)){
   map.set(name,{...server,state:null});
  }
 }
 return map;
}
module.exports={parse,byName,relativeScript,scriptMismatch,transportMismatch};
