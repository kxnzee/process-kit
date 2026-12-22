#!/usr/bin/env node
'use strict';
// Local installation/stdio check only. Never sends working credentials or invokes business tools.
// Поднятые серверы и имена заведённых ключей берутся живым вызовом интерфейса клиента (`mcp list`,
// `mcp list-secrets`); интерфейс ищется по месту установки, а не по имени из PATH (client-cli.js).
// Сохранённые снимки (--list, --secrets) перебивают живой вызов там, где интерфейс поднимать нельзя.
// Состояние подтверждений берётся из сохранённых настроек клиента (client-servers.js), подъём
// локального сервера — из --probe.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {inside}=require('../core/safe-path');
const clientCli=require('./client-cli');
const clientSecrets=require('./client-secrets');
const clientServers=require('./client-servers');
const {validSettings,endpoints,endpoint,conflicts,PROJECT_ERROR}=require('./client-settings');
const {workspaceRoot}=require('../git/read');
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
// Ожидание живого вызова клиента по умолчанию берётся у самого интерфейса; снимок состояния для
// обратной связи передаёт короткое ожидание, чтобы подготовка отправки не зависела на полном обходе
// подключений, и честно получает «не проверено» вместо долгого ответа. Живых вызова два (список
// серверов и список ключей), поэтому ожидающий здесь читатель вправе задать абсолютный дедлайн:
// тогда остаток пересчитывается перед каждым вызовом, а не один раз на оба.
async function check(cwd,{probe:withProbe=false,listFile=null,secretFile=null,cli=null,timeout=clientCli.WAIT,deadline=null}={}){
 // Вызов короче этого порога ничего не успевает узнать, поэтому честнее не делать его вовсе.
 const MIN_LIVE_MS = 1500;
 const budget = () => deadline === null ? timeout : Math.min(timeout, deadline - Date.now());
 const servers=[],refs=new Map(),hints=[],sections=new Map();
 const catalog=require('../config/config');
 // Нечитаемый файл настроек копии — не «серверов нет», а «секции неизвестны»: иначе отказ выглядел
 // бы как необъяснимая ошибка проверки, а не как повреждённая копия.
 let data;
 try{data=JSON.parse(fs.readFileSync(inside(cwd,'.gigacode/settings.json'),'utf8'));}catch{}
 if(!validSettings(data))return {
  status:'blocked',probe:withProbe,dataAccess:'not-checked',servers,
  counts:{total:null,remote:null,lifted:null,awaitingApproval:null},
  listing:{source:null,reason:'invalid-settings'},
  hints:[PROJECT_ERROR]
 };
 const project=data.mcpServers||{},names=new Set(Object.keys(project)),external=new Set();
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
   if(source!=='defaultServer'&&!Object.hasOwn(project,server)&&server!==entry.defaultServer)external.add(server);
  }
  for(const store of [...settings.taskStores,...settings.codeStores]){
   if(store.enabled!==false&&defaults.has(store.mcpServer))names.add(store.mcpServer);
  }
 }
 const configReady=!hints.length,file=listFile?path.resolve(cwd,listFile):null;
 const saved=file?read(file,hints):null;
 // Поднятые серверы берутся живым вызовом интерфейса клиента; сохранённый вывод (--list) перебивает
 // его там, где интерфейс поднимать нельзя. Отказ вызова — «состояние неизвестно», а не «серверы не
 // подняты»: имена и адреса секций при этом по-прежнему разобраны из настроек самой копии.
 const live=file?null:budget()<MIN_LIVE_MS?{ok:false,reason:'budget-exhausted',source:null}
  :clientCli.list(cwd,{cli,timeout:budget()});
 const parsed=saved!==null?{file:listFile,...mcpList.parse(saved)}
  :live&&live.ok?{file:'живой ответ клиента',...mcpList.parse(live.output)}:null;
 const listing=parsed?.servers.length?parsed:null;
 if(parsed&&!listing)hints.push('Список серверов клиента не распознан. Запуск подключений не проверен.');
 const lifted=listing?mcpList.byName(listing):new Map();
 const listOrigin=listing&&(live?.ok?'признак взят из живого ответа клиента и описывает момент запроса':
  'признак взят из сохранённого вывода "mcp list" и живую сессию не описывает');
 if(!listing&&live&&!live.ok)hints.push('Список серверов клиента не получен: '+(clientCli.REASONS[live.reason]||live.reason)+
  ' — поднятые подключения не проверены. Передайте сохранённый вывод (--list <файл>) или задайте вход интерфейса (--cli <файл>, переменная '+clientCli.ENV+').');
 const profile=endpoints();
 let machine=clientServers.inventory(cwd,{profile});
 for(const name of [...names].sort()){
  const config=project[name],args=config?.args;
  const arg=Array.isArray(args)&&typeof args[0]==='string'?args[0].replace(/\\/g,'/'):null;
  if(!Object.hasOwn(project,name)){
   if(external.has(name)||machine.servers.has(name))servers.push({name,status:'unconfirmed'});
   else servers.push({name,status:'missing',reason:'configuration'});
   continue;
  }
  const point=endpoint(config);
  sections.set(name,point);
  if(point.invalid){servers.push({name,status:'failed',reason:'unsupported-entry',invalid:true});continue;}
  const needed=clientSecrets.refsOf(config);
  if(needed.length)refs.set(name,needed);
  // Секция с адресом транспорта — удалённый сервер: файлов у него нет, запускать нечего, и он не
  // «сломанная локальная сборка». До этого удалённые подключения поставки давали failed на каждой
  // копии, и проверка не могла стать completed даже при целых файлах локальных серверов.
  if(!config.command&&(typeof config.httpUrl==='string'||typeof config.url==='string')){servers.push({name,status:'remote',transport:'http'});continue;}
  if(config.command!=='node'||!Array.isArray(args)||args.length!==1||!/^\.?\/?\.gigacode\/mcp\/[a-z0-9-]+\/dist\/index\.js$/.test(arg||'')){servers.push({name,status:'failed',reason:'unsupported-entry'});continue;}
  const rel=arg.replace(/^\.\//,''),file=inside(cwd,rel);
  if(!fs.existsSync(file)){servers.push({name,status:'missing',reason:'server-files',file:rel});continue;}
  servers.push({name,file:rel,status:'installed'});
 }
 // Перед каждой пробой учитываем отказ. После последней все счётчики используют одну сверку.
 if(withProbe)for(const server of servers){
  if(server.status!=='installed')continue;
  if(machine.approvalOf(server.name,true)==='rejected'){server.probeSkipped='rejected';continue;}
  Object.assign(server,await probe(cwd,inside(cwd,server.file)));
  machine=clientServers.inventory(cwd,{profile});
 }
 // The installation status (including "remote" and "unconfirmed") is separate
 // from the connection reported by the client and from reading business data.
 for(const server of servers){
  server.clientState=listing?(lifted.get(server.name)?.state||'unknown'):'not-checked';
  // Подтверждение спрашивается только у секций, объявленных в этой копии: записи клиента для них
  // ищем по пути копии. Для выбранного внешнего сервера поле остаётся 'not-gated'.
  server.approval=machine.approvalOf(server.name,Object.hasOwn(project,server.name));
  if(conflicts(sections.get(server.name),machine.servers.get(server.name),lifted.get(server.name))){
   server.conflict=true;
   server.clientState='unknown';
   hints.push('Проверьте расхождение в описании подключения '+server.name+' до согласования.');
  }
  if(server.status==='unconfirmed'&&server.clientState==='ready')server.status='external';
  server.approvalNeeded=clientServers.approvalNeeded(server.approval,live?.ok?server.clientState:null,server);
 }
 const pending=servers.filter(server=>server.approvalNeeded);
 const result={status:configReady&&servers.every(server=>!server.probeSkipped&&['installed','ready','remote','external'].includes(server.status))?'completed':'blocked',probe:withProbe,dataAccess:'not-checked',servers};
 result.counts={total:servers.length,remote:servers.filter(server=>server.status==='remote').length,lifted:null,
  awaitingApproval:pending.length};
 // Откуда взят признак «поднят» и почему он не получен: таймаут, отсутствие интерфейса, длинный ответ
 // и исчерпанный бюджет — разные вещи, и потребитель обязан называть ту причину, которая была.
 result.listing=listing?{source:live?.ok?'live':'saved'}
  :{source:null,reason:parsed?'unrecognized-list':live?live.reason:'saved-output-unreadable'};
 // «blocked» без ближайшего шага в пилоте читалось как тупик: назвать операцию, а не только статус.
 const files=servers.filter(server=>server.reason==='server-files').map(server=>server.name);
 const absent=servers.filter(server=>server.reason==='configuration').map(server=>server.name);
 const broken=servers.filter(server=>server.status==='failed').map(server=>server.name);
 if(files.length)hints.push('Ближайший шаг: распаковать архив поставки (rk-install-local-mcp) — нет файлов серверов: '+files.join(', ')+'.');
 if(absent.length)hints.push('Ближайший шаг: вернуть секции '+absent.join(', ')+' в .gigacode/settings.json — имена берёт справочник поставки этого уровня.');
 if(broken.length)hints.push('Ближайший шаг: сверить форму секций '+broken.join(', ')+' — проверка понимает локальный запуск node <путь>/dist/index.js и удалённый адрес httpUrl/url.');
 const unconfirmed=servers.filter(server=>server.status==='unconfirmed');
 if(unconfirmed.length)hints.push('Выбранные внешние серверы эта проверка не видит (их файлов нет в копии): '+unconfirmed.map(server=>server.name).join(', ')+'. Проверяют их живым чтением системы, реже — сохранённым ответом клиента (--list).');
 // Подтверждения и имена ключей относятся к секциям этой копии и берутся из её настроек, поэтому
 // разбираются до остальных выводов: в копии с нераспакованными файлами серверов человеку всё равно
 // нужно знать, под какими именами заводить доступы и какие секции ещё не подтверждены.
 result.approvals={file:machine.approvals.file,readable:machine.approvals.readable};
 if(!machine.approvals.readable)hints.push('Файл подтверждений клиента не читается ('+machine.approvals.file+').');
 if(pending.length)hints.push('Ожидают подтверждения проектные серверы '+pending.map(server=>server.name).join(', ')+'. Порядок согласования указан в .gigacode/references/mcp-approval.md.');
 const rejected=servers.filter(server=>server.approval==='rejected');
 if(rejected.length)hints.push('Запуск этих серверов отклонён в клиенте: '+rejected.map(server=>server.name).join(', ')+' — требуется решение человека, а не повторная настройка.');
 // Имена ключей объявляет сама копия ссылками `$secret:` в своих секциях, поэтому список всегда
 // проектный: личные подключения человека сюда не попадают. Значения не читаются нигде.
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
 else if(refs.size){
  const declared=[...new Set([...refs.values()].flat())];
  // Имена ключей объявляет сама копия ссылками `$secret:`, заведены ли они под этими именами —
  // отвечает живой список клиента. При уже известном отказе интерфейса второй вызов не делается.
  const liveSecrets=live&&!live.ok?{ok:false,reason:live.reason,source:live.source}
   :budget()<MIN_LIVE_MS?{ok:false,reason:'budget-exhausted',source:null}:clientCli.secrets(cwd,{cli,timeout:budget()});
  const verdict=liveSecrets.ok?clientSecrets.compare(declared,clientSecrets.parse(liveSecrets.output)):null;
  result.secrets={source:liveSecrets.ok?'живой ответ клиента':'не получен',declared:declared.length,names:declared,
   valuesChecked:!!(verdict&&verdict.usable),...(verdict&&verdict.usable?{found:verdict.found,missing:verdict.missing}:{})};
  if(!verdict)hints.push('Список ключей клиента не получен: '+(clientCli.REASONS[liveSecrets.reason]||liveSecrets.reason)+
   ' — заведённость значений не сверена. Передайте сохранённый вывод (--secrets <файл>) или задайте вход интерфейса (--cli <файл>, переменная '+clientCli.ENV+').');
  else if(!verdict.usable)hints.push(verdict.unnamed?'Сверка ключей не выполнена: клиент скрыл имена ключей в списке ('+verdict.unnamed+' строк), отсутствие ключа ничего не доказывает — проверять живым чтением системы.':
   'Сверка ключей не выполнена: список пуст или его форма не распознана, пар вида "<имя>/<ключ>" не найдено.');
  else if(verdict.missing.length)hints.push('Нет заведённых ключей: '+verdict.missing.join(', ')+' — значения вводит хранилище GigaCode под этими именами.');
  else hints.push('Все '+verdict.declared+' объявленных ссылок $secret: найдены в списке ключей клиента; заведены ли значения — сверка не проверяет.');
 }
 if(files.length||absent.length||broken.length){result.hints=hints;return result;}
 // Целые файлы — не доступ. Здесь остаётся то, что проверка сама не видит: поднятые серверы,
 // заведённые значения доступов, согласие человека. Подъём сервера даёт живой список клиента,
 // подъём локального сервера без клиента — --probe, доступность данных — живое чтение системы.
 if(listing){
  const ready=[],notListed=[];
  for(const server of servers){if(server.clientState==='ready')ready.push(server.name);else notListed.push(server.name);}
  result.counts.lifted=ready.length;
  result.lifted={file:listing.file,ready:ready.length,total:servers.length,notReady:notListed,unknownLines:listing.unknown.length};
  hints.push('Поднято '+ready.length+' из '+servers.length+(notListed.length?', не подняты: '+notListed.join(', '):'')+' — '+listOrigin+'.');
  if(listing.unknown.length)hints.push('Строк вывода клиента, не разобранных как серверы: '+listing.unknown.length+' — их содержимое здесь не печатается.');
 }
 else hints.push('Поднято ли подключение — не видно: подъём локального сервера даёт --probe, доступность данных — живое чтение системы.');
 result.hints=hints;
 return result;
}
// Сохранённый вывод клиента лежит вне копии (временный файл), поэтому чтение по path.resolve, как у
// команды access, а отсутствующий файл — отдельная строка отчёта, а не молчаливая «пустая сверка».
function read(file,hints){try{return fs.readFileSync(file,'utf8');}catch{hints.push('Файл не читается: '+file+' — соответствующая сверка не выполнена.');return null;}}
module.exports={check};
const USAGE='node tools/kit.js mcp-check [--probe] [--list <файл вывода mcp list>] [--secrets <файл вывода mcp list-secrets>] [--cli <файл интерфейса клиента>]';
if(require.main===module){(async()=>{
 const args=process.argv.slice(2),options={probe:false};
 const flags={'--list':'listFile','--secrets':'secretFile','--cli':'cli'};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--probe')options.probe=true;
  else if(Object.hasOwn(flags,arg)&&args[i+1]?.trim()&&!args[i+1].startsWith('--'))options[flags[arg]]=args[++i];
  else{console.error(USAGE);process.exitCode=2;return;}
 }
 const result=await check(workspaceRoot(process.cwd()),options);
 console.log(JSON.stringify(result,null,2));
 if(result.status!=='completed')process.exitCode=1;
})().catch(()=>{console.error('Не удалось проверить локальную установку MCP');process.exitCode=1;});}
