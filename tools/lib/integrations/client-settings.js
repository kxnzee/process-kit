'use strict';
// Для сверки из настроек клиента берём очищенные адреса и путь запуска.
// Форму локальной команды проверяем без запуска. Саму команду, остальные аргументы
// и значения доступов в результат не включаем.
// Нужен потому, что локальный stdio-сервер не показывает адрес в выводе `mcp list`, а сверять
// два имени одной системы надо по адресу, а не по каталогу, из которого её подняли.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {hash}=require('../runtime/run-storage');
const {isDeepStrictEqual}=require('node:util');
// Исходные секции нужны только для сверки одноимённых записей. Не передаём их потребителям.
const declarations=new WeakMap();
const URL_VARIABLE=/^[A-Za-z0-9_]*URL$/;
function file(){
 const configured=process.env.GIGACODE_HOME||path.join(os.homedir(),'.gigacode');
 const home=/^~(?:[/\\]|$)/.test(configured)?path.join(os.homedir(),configured.slice(2)):path.resolve(configured);
 return path.join(home,'settings.json');
}
// Адрес точки доступа печатается в сводке и попадает в сохраняемый --json, поэтому из него
// вырезаются userinfo (`https://user:tok3n@host/…`) и запрос с фрагментом (`?token=…`): значение
// доступа, записанное прямо в URL секции, не должно утекать в вывод прогона. Точка доступа при
// этом та же — хост и путь, по которым и сверяются два имени одной системы.
function safeUrl(address){
 if(typeof address!=='string')return null;
 const value=address.trim(),base=value.split(/[?#]/,1)[0];
 // URL допускает лишние слеши. Не публикуем неоднозначную границу имени хоста.
 if(!/^https?:\/\/[^/]/i.test(value)||/[\\\s]/.test(value)||!URL.canParse(value))return null;
 if(base.indexOf('://')!==base.lastIndexOf('://'))return null;
 return base.replace(/^(\w+:\/\/)[^/\s]*@/i,'$1');
}
// Только адреса: ключ обязан заканчиваться на URL, значение — быть http(s)-адресом.
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function urlsOf(config){
 const urls=[];
 for(const [key,value]of Object.entries(object(config?.env)?config.env:{})){
  if(URL_VARIABLE.test(key)&&typeof value==='string'&&/^https?:/i.test(value.trim()))urls.push({key,url:safeUrl(value)});
 }
 return urls;
}
// Адрес из env помогает сопоставить локальные серверы, но не заменяет команду запуска.
function endpoint(config){
 const direct=['httpUrl','url'].filter(key=>Object.hasOwn(config||{},key));
 const points=direct.length?direct.map(key=>({key:'httpUrl',url:safeUrl(config[key])})):urlsOf(config);
 const urls=points.map(item=>item.url);
 const command=typeof config?.command==='string'&&config.command.trim(),args=config?.args;
 const node=command&&/(?:^|[\\/])node(?:\.exe)?$/i.test(command);
 const script=node&&Array.isArray(args)&&typeof args[0]==='string'?args[0].replace(/\\/g,'/'):null;
 const invalid=urls.includes(null)||(direct.length
  ?config.command!==undefined||new Set(urls).size!==1
  :!command||/^TODO/i.test(command)||node&&(!script?.trim()||/^TODO/i.test(script.trimStart()))||
   args!==undefined&&(!Array.isArray(args)||!args.every(arg=>typeof arg==='string'))||
   config?.env!==undefined&&!object(config.env));
 const point={url:urls[0]||null,urlKey:points[0]?.key||null,urls,script,invalid};
 declarations.set(point,config);
 return point;
}
function relativeScript(file){
 const value=String(file||'').replace(/\\/g,'/').replace(/^\.\//,'');
 const at=value.lastIndexOf('.gigacode/mcp/');
 return at<0?value:value.slice(at);
}
function isUrl(value){return typeof value==='string'&&/^https?:\/\/\S+$/i.test(value.trim());}
// Адреса сервера: у HTTP-секции один, у локального их может быть несколько (BITBUCKET_URL плюс
// служебный адрес). Система узнаётся по совпадению любого адреса, а не по имени переменной.
function addresses(entry){
 if(!entry)return [];
 const list=Array.isArray(entry.urls)?entry.urls.filter(isUrl).map(url=>url.trim()):[];
 return list.length?list:isUrl(entry.url)?[entry.url.trim()]:[];
}
// Совпадение — адрес точки доступа, а у серверов без адреса путь скрипта запуска.
// Адрес и скрипт не подменяют друг друга: сервер без адреса не равен серверу с адресом.
// Путь локального сервера сравнивается от .gigacode/mcp: у человека своя копия с другим
// каталогом-родителем (клиент печатает абсолютный путь), а сервер тот же.
function sameAccess(left,right){
 if(!left||!right)return false;
 const a=addresses(left),b=addresses(right);
 // Пока хоть у одной стороны есть адрес, сравнение идёт только по адресам: сервер без адреса
 // не признаётся тем же сервером, и личный битбакет на другой инсталляции не подставится.
 if(a.length||b.length)return a.some(url=>b.includes(url));
 if(left.script&&right.script)return relativeScript(left.script)===relativeScript(right.script);
 return false;
}
// Короткое Connected не содержит описания. Сравниваем только известные признаки.
function conflicts(section,personal,entry){
 if(personal&&(personal.invalid||section&&!isDeepStrictEqual(declarations.get(section),declarations.get(personal))))return true;
 if(!section&&entry?.state==='pending-approval')return true;
 const point=section||personal;
 if(!point||!entry)return false;
 if(!entry.state||entry.url&&!point.urls.includes(entry.url))return true;
 if(entry.script&&point.script&&relativeScript(entry.script)!==relativeScript(point.script))return true;
 const remote=point.urlKey==='httpUrl';
 return entry.transport==='stdio'?remote:!remote&&['http','sse','streamable-http'].includes(entry.transport);
}
const PROJECT_ERROR='Файл настроек копии не читается (.gigacode/settings.json). Состав секций неизвестен. Проверьте файл, сохранив текущие настройки.';
function validSettings(data){
 return object(data)&&(!Object.hasOwn(data,'mcpServers')||object(data.mcpServers));
}
function endpoints(clientFile=file()){
 try{
  const text=fs.readFileSync(clientFile,'utf8'),data=JSON.parse(text);
  if(validSettings(data)){
   const servers=new Map(Object.entries(data.mcpServers||{}).map(([name,config])=>[name,endpoint(config)]));
   const excluded=new Set(Array.isArray(data.mcp?.excluded)?data.mcp.excluded:[]);
   // Для защиты от смены учётной записи при том же URL. Отпечаток остаётся внутри сверки.
   return {file:clientFile,servers,excluded,readable:true,revision:hash(text)};
  }
 }catch(error){
  if(error.code==='ENOENT')return {file:clientFile,servers:new Map(),readable:false,missing:true};
 }
 return {file:clientFile,servers:new Map(),readable:false};
}
module.exports={file,endpoints,validSettings,PROJECT_ERROR,endpoint,conflicts,relativeScript,sameAccess,addresses,urlsOf,safeUrl};
