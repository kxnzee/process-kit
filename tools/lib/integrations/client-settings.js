'use strict';
// Файл настроек клиента принадлежит клиенту: из него берётся только адрес точки доступа —
// значения переменных env с окончанием _URL (BITBUCKET_URL, CONFLUENCE_URL и так далее).
// Имена и значения доступов (токены, пароли, ссылки $secret:) не читаются, не сохраняются
// и не печатаются: структура содержит исключительно пары «имя переменной, адрес».
// Нужен потому, что локальный stdio-сервер не показывает адрес в выводе `mcp list`, а сверять
// два имени одной системы надо по адресу, а не по каталогу, из которого её подняли.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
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
 return String(address||'').trim().replace(/^(\w+:\/\/)[^@/\s]*@/i,'$1').replace(/[?#].*$/,'');
}
// Только адреса: ключ обязан заканчиваться на URL, значение — быть http(s)-адресом.
function urlsOf(config){
 const env=config&&config.env&&typeof config.env==='object'&&!Array.isArray(config.env)?config.env:{};
 const urls=[];
 for(const [key,value]of Object.entries(env)){
  if(!URL_VARIABLE.test(key)||typeof value!=='string')continue;
  const address=value.trim();
  if(/^https?:\/\/\S+$/i.test(address))urls.push({key,url:safeUrl(address)});
 }
 return urls;
}
// Для HTTP точка доступа задаётся транспортом. Адреса из env нужны для локального сервера.
function endpoint(config){
 const direct=typeof config?.httpUrl==='string'?config.httpUrl.trim():typeof config?.url==='string'?config.url.trim():null;
 const urls=/^https?:\/\/\S+$/i.test(direct||'')?[{key:'httpUrl',url:safeUrl(direct)}]:urlsOf(config);
 return {url:urls[0]?.url||null,urlKey:urls[0]?.key||null,urls:urls.map(item=>item.url)};
}
function scriptOf(config){
 const script=Array.isArray(config?.args)?config.args[0]:null;
 return typeof script==='string'?script.replace(/\\/g,'/'):null;
}
function endpoints(clientFile=file()){
 try{
  const data=JSON.parse(fs.readFileSync(clientFile,'utf8'));
  const servers=new Map();
  for(const [name,config]of Object.entries(data&&data.mcpServers&&typeof data.mcpServers==='object'?data.mcpServers:{})){
   servers.set(name,{...endpoint(config),script:scriptOf(config)});
  }
  return {file:clientFile,servers,readable:true};
 }catch{return {file:clientFile,servers:new Map(),readable:false};}
}
module.exports={file,endpoints,endpoint,scriptOf,urlsOf,safeUrl};
