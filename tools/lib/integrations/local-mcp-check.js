#!/usr/bin/env node
'use strict';
// Local installation/stdio check only. Never sends working credentials or invokes business tools.
// Evidence about the client (lifted servers, key names) is read from saved command output the
// caller passes in — this check never starts the client itself, so a second instance of it cannot
// fail on the protected storage (see .gigacode/references/mcp-approval.md).
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {inside}=require('../core/safe-path');
const clientSecrets=require('./client-secrets');
const mcpList=require('./mcp-list');
// Имя инструмента без параметров для tools/call probe (только read-операции).
// Если сервер его не предоставляет — probe не падает, а отмечает как «tools/call не тестируется».
const CALL_PROBE_NAME='bitbucket_get_me';
function probe(cwd,file,timeout=8000){return new Promise(resolve=>{
 const inherited=Object.fromEntries(['PATH','Path','SystemRoot','COMSPEC','TEMP','TMP'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
 const child=spawn(process.execPath,[file],{cwd,windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...inherited,BITBUCKET_URL:'https://example.invalid',BITBUCKET_TOKEN:'probe',USER:'probe',PASSWORD:'probe',SMTP_FROM:'probe@example.invalid',LDAP_BIND_DN:'probe',LDAP_BIND_PASSWORD:'probe'}});
 let settled=false,buffer='',outcome,probeTools=null,nextId=3;
 // Windows keeps cwd/files busy until the child and its stdio handles are closed.
 const finish=result=>{if(settled)return;settled=true;outcome=result;clearTimeout(timer);child.kill();};
 child.once('close',()=>{if(!settled)finish({status:'failed',reason:'exited-before-tools'});resolve(outcome);});
 const timer=setTimeout(()=>finish({status:'failed',reason:'timeout'}),timeout);
 child.on('error',()=>finish({status:'failed',reason:'start-failed'}));child.on('exit',()=>finish({status:'failed',reason:'exited-before-tools'}));child.stdin.on('error',()=>{});
 const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
 child.stdout.on('data',chunk=>{
  buffer+=chunk.toString();if(buffer.length>1024*1024)return finish({status:'failed',reason:'response-too-large'});
  let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);let message;try{message=JSON.parse(line);}catch{continue;}
   if(message.id===1){if(message.error||!message.result)return finish({status:'failed',reason:'initialize-failed'});send({jsonrpc:'2.0',method:'notifications/initialized'});send({jsonrpc:'2.0',id:2,method:'tools/list',params:{}});}
   if(message.id===2){
    if(message.error||!Array.isArray(message.result?.tools))return finish({status:'failed',reason:'tools-list-failed'});
    probeTools=message.result.tools;
    const found=probeTools.find(t=>t.name===CALL_PROBE_NAME);
    if(found){
     send({jsonrpc:'2.0',id:nextId++,method:'tools/call',params:{name:CALL_PROBE_NAME,arguments:{}}});
    }else{
     finish({status:'ready',tools:message.result.tools.length,callProbe:'not_available'});
    }
    return;
   }
   if(message.id===nextId-1){
    // Ответ на tools/call — не ошибка и не пустой результат = инструмент исполняемый.
    const callOk=!message.error&&message.result&&message.result.content&&message.result.content.length>0;
    finish({status:'ready',tools:message.result?.tools?.length||probeTools?.length||0,callProbe:callOk?'ok':'skipped'});
   }
  }
 });
 send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'rockit-install-check',version:'1.0.0'}}});
});}
async function check(cwd,{probe:withProbe=false,listFile=null,secretFile=null}={}){
 const data=JSON.parse(fs.readFileSync(inside(cwd,'.gigacode/settings.json'),'utf8')),servers=[],refs=new Map();
 const catalog=require('../config/config');
 const project=data.mcpServers||{},names=new Set(Object.keys(project)),external=new Set();
 const hints=[];
 let settings;
 if(fs.existsSync(inside(cwd,catalog.FILES.master))){
  try{settings=catalog.loadConfig(cwd);}
  catch{hints.push('Не удалось прочитать конфигурацию уровней RocKit. Проверьте её через setup-status, выбранные привязки неизвестны.');}
 }
 if(settings){
  const defaults=new Set();
  for(const [alias,entry]of Object.entries(settings.mcpServersAlias)){
   if(entry.defaultServer)defaults.add(entry.defaultServer);
   if(!entry.defaultServer&&!settings.mcpNames[alias])continue;
   const {server,source}=catalog.resolveService(settings,alias);
   names.add(server);
   if(source!=='defaultServer'&&!project[server]&&server!==entry.defaultServer)external.add(server);
  }
  for(const store of [...settings.taskStores,...settings.codeStores]){
   if(store.enabled!==false&&defaults.has(store.mcpServer))names.add(store.mcpServer);
  }
 }
 const configReady=!hints.length,file=listFile?path.resolve(cwd,listFile):null;
 const text=file?read(file,hints):null;
 const listing=text!==null?mcpList.parse(text):null,lifted=listing?mcpList.byName(listing):new Map();
 for(const name of [...names].sort()){
  const config=project[name],args=config?.args;
  const arg=Array.isArray(args)&&typeof args[0]==='string'?args[0].replace(/\\/g,'/'):null;
  if(!config){
   if(external.has(name))servers.push({name,status:lifted.get(name)?.state==='ready'?'external':'unconfirmed'});
   else servers.push({name,status:'missing',reason:'configuration'});
   continue;
  }
  const needed=clientSecrets.refsOf(config);
  if(needed.length)refs.set(name,needed);
  // Секция с адресом транспорта — удалённый сервер: файлов у него нет, запускать нечего, и он не
  // «сломанная локальная сборка». До этого удалённые подключения поставки давали failed на каждой
  // копии, и проверка не могла стать completed даже при целых файлах локальных серверов.
  if(!config.command&&(typeof config.httpUrl==='string'||typeof config.url==='string')){servers.push({name,status:'remote',transport:'http'});continue;}
  if(config.command!=='node'||!Array.isArray(args)||args.length!==1||!/^\.?\/?\.gigacode\/mcp\/[a-z0-9-]+\/dist\/index\.js$/.test(arg||'')){servers.push({name,status:'failed',reason:'unsupported-entry'});continue;}
  const rel=arg.replace(/^\.\//,''),file=inside(cwd,rel);
  if(!fs.existsSync(file)){servers.push({name,status:'missing',reason:'server-files',file:rel});continue;}
  servers.push({name,file:rel,...(withProbe?await probe(cwd,file):{status:'installed'})});
 }
 // The installation status (including "remote" and "unconfirmed") is separate
 // from the connection reported by the client and from reading business data.
 for(const server of servers)server.clientState=listing?(lifted.get(server.name)?.state||'unknown'):'not-checked';
 const result={status:configReady&&servers.every(server=>['installed','ready','remote','external'].includes(server.status))?'completed':'blocked',probe:withProbe,dataAccess:'not-checked',servers};
 result.counts={total:servers.length,remote:servers.filter(server=>server.status==='remote').length,lifted:null};
 // «blocked» без ближайшего шага в пилоте читалось как тупик: назвать операцию, а не только статус.
 const files=servers.filter(server=>server.reason==='server-files').map(server=>server.name);
 const absent=servers.filter(server=>server.reason==='configuration').map(server=>server.name);
 const broken=servers.filter(server=>server.status==='failed').map(server=>server.name);
 if(files.length)hints.push('Ближайший шаг: распаковать архив поставки (rk-install-local-mcp) — нет файлов серверов: '+files.join(', ')+'.');
 if(absent.length)hints.push('Ближайший шаг: вернуть секции '+absent.join(', ')+' в .gigacode/settings.json — имена берёт справочник поставки этого уровня.');
 if(broken.length)hints.push('Ближайший шаг: сверить форму секций '+broken.join(', ')+' — проверка понимает локальный запуск node <путь>/dist/index.js и удалённый адрес httpUrl/url.');
 const unconfirmed=servers.filter(server=>server.status==='unconfirmed');
 if(unconfirmed.length)hints.push('Сверьте выбранные внешние серверы по свежему выводу mcp list (--list): '+unconfirmed.map(server=>server.name).join(', ')+'.');
 if(files.length||absent.length||broken.length){result.hints=hints;return result;}
 // Целые файлы — не доступ. Здесь остаётся то, что проверка сама не видит: поднятые серверы,
 // заведённые ключи, согласие человека; поэтому же признаки берутся из сохранённого вывода клиента.
 if(listing){
  const ready=[],notListed=[];
  for(const server of servers){const entry=lifted.get(server.name);if(entry&&entry.state==='ready')ready.push(server.name);else notListed.push(server.name);}
  result.counts.lifted=ready.length;
  result.lifted={file,ready:ready.length,total:servers.length,notReady:notListed,unknownLines:listing.unknown.length};
  hints.push('Поднято '+ready.length+' из '+servers.length+(notListed.length?', не подняты: '+notListed.join(', '):'')+' — признак взят из сохранённого вывода "mcp list" и живую сессию не описывает.');
  if(listing.unknown.length)hints.push('Строк вывода клиента, не разобранных как серверы: '+listing.unknown.length+' — их содержимое здесь не печатается.');
 }
 else if(!listFile)hints.push('Сколько серверов поднято — здесь не проверяется: сохранить вывод "gigacode mcp list" во временный файл вне копии и выполнить node tools/kit.js mcp-check --list <файл>.');
 if(secretFile){
  const file=path.resolve(cwd,secretFile),text=read(file,hints);
  if(text!==null){
   const expected=[...new Set([...refs.values()].flat())],verdict=clientSecrets.compare(expected,clientSecrets.parse(text));
   // При скрытых или нераспознанных именах списки found/missing не печатают: отсутствие имени
   // в таком списке ничего не доказывает, а читатель поверил бы ему как вердикту.
   result.secrets={file,declared:verdict.declared,usable:verdict.usable,unnamed:verdict.unnamed,listed:verdict.listed,clientOnly:verdict.clientOnly,unknownLines:verdict.unknownLines,...(verdict.usable?{found:verdict.found,missing:verdict.missing}:{})};
   if(!verdict.usable)hints.push(verdict.unnamed?'Сверка ключей не выполнена: клиент скрыл имена ключей в списке ('+verdict.unnamed+' строк), отсутствие ключа ничего не доказывает — проверять живым чтением системы.':
    'Сверка ключей не выполнена: список пуст или его форма не распознана, пар вида "<имя>/<ключ>" не найдено: '+file+'.');
   else if(verdict.missing.length)hints.push('Нет заведённых ключей: '+verdict.missing.join(', ')+' — значения вводит хранилище GigaCode под этими именами.');
   else hints.push('Все '+verdict.declared+' объявленных ссылок $secret: найдены в списке ключей клиента; заведены ли значения — сверка не проверяет.');
  }
 }
 else if(refs.size)hints.push('Сверку ключей доступа выполняют так: сохранить вывод "gigacode mcp list-secrets" во временный файл вне копии и выполнить node tools/kit.js mcp-check --secrets <файл>.');
 const pending=servers.filter(server=>project[server.name]&&server.clientState==='pending-approval');
 if(pending.length)hints.push('Клиент ожидает подтверждения проектных серверов: '+pending.map(server=>server.name).join(', ')+'. Порядок согласования — .gigacode/references/mcp-approval.md.');
 result.hints=hints;
 return result;
}
// Сохранённый вывод клиента лежит вне копии (временный файл), поэтому чтение по path.resolve, как у
// команды access, а отсутствующий файл — отдельная строка отчёта, а не молчаливая «пустая сверка».
function read(file,hints){try{return fs.readFileSync(file,'utf8');}catch{hints.push('Файл не читается: '+file+' — соответствующая сверка не выполнена.');return null;}}
module.exports={check};
const USAGE='node tools/kit.js mcp-check [--probe] [--list <файл вывода mcp list>] [--secrets <файл вывода mcp list-secrets>]';
if(require.main===module){(async()=>{
 const args=process.argv.slice(2),options={probe:false};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--probe')options.probe=true;
  else if(arg==='--list')options.listFile=args[++i];
  else if(arg==='--secrets')options.secretFile=args[++i];
  else{console.error(USAGE);process.exitCode=2;return;}
 }
 if(process.exitCode)return;
 const result=await check(require('../core/paths').root(),options);
 console.log(JSON.stringify(result,null,2));
 if(result.status!=='completed')process.exitCode=1;
})().catch(()=>{console.error('Не удалось проверить локальную установку MCP');process.exitCode=1;});}
