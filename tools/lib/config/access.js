#!/usr/bin/env node
'use strict';
// Подключения без дублей: какое поднятое на машине подключение отвечает каждому имени
// справочника mcpServersAlias, чем это подтверждено и что требует решения человека.
// Читает проектный .gigacode/settings.json, сохранённый вывод клиента `mcp list` и адреса из
// файла настроек клиента — только переменные env с окончанием _URL (client-settings.js).
// Значения доступов не читаются и не печатаются ни там, ни в другом.
const fs=require('node:fs'),path=require('node:path');
const {root}=require('../core/paths'),{inside}=require('../core/safe-path'),{loadConfig,loadMaster,isAlias}=require('../config/config');
const mcpList=require('../integrations/mcp-list');
const clientSettings=require('../integrations/client-settings');

function survey(cwd,{listFile=null,plan:processName=null,params={},clientFile=null}={}){
 const master=loadMaster(cwd),config=loadConfig(cwd),settings=settingsOf(cwd);
 const listing=listFile?{file:listFile,...mcpList.parse(fs.readFileSync(path.resolve(cwd,listFile),'utf8'))}:{file:null,servers:[],unknown:[]};
 const lifted=mcpList.byName(listing);
 const client=clientSettings.endpoints(clientFile?path.resolve(cwd,clientFile):undefined);
 // Одно имя может быть объявлено в проектном файле, в файле клиента и поднято в сессии — это одно
 // подключение, поэтому сведения о нём сливаются в одну запись. Имя из вывода клиента получает
 // адрес из файла настроек клиента: локальный stdio-сервер в выводе адреса не показывает.
 const machines=machinesOf(settings.servers,client.servers,lifted);
 const services=[];
 for(const [service,entry]of Object.entries(master.mcpServersAlias||{})){
  // Эталон для сверки — адрес секции поставки, а не секция под её фактическим именем:
  // на машине секция зовётся по-своему (jira-http вместо rk-jira), и тогда дубль не ищется.
  const fallback=entry.defaultServer||null,own=fallback?settings.servers.get(fallback):null;
  const reference=own&&(own.url||own.script)?{name:fallback,...own}:null;
  const bound=config.mcpNames[service]||null,server=bound?bound.server:fallback;
  // Привязка обязана вести на имя, которое машина знает: проектная секция, имя из файла настроек
  // клиента или поднятый в сессии сервер. Имя из mcpNames, которого там нет, уходит в план как
  // вызов mcp__<несуществующего>__* и не вытесняет секцию поставки.
  const bindingKnown=!bound||machines.has(bound.server);
  // Кандидаты — только совпавшие по адресу или по пути скрипта. Совпадение имени без адреса
  // кандидатом не считается: у meta и meta-anything имя похоже, а точка доступа другая.
  const candidates=[];
  for(const item of machines.values())if(item.server!==fallback&&sameAccess(item,reference))candidates.push({server:item.server,level:item.level,...pick(item),inSession:item.inSession});
  // Два имени одного локального сервера — не развилка: секция поставки и сервер человека
  // различаются каталогом-родителем, а путь внутри .gigacode/mcp у них один. Остаётся одно имя,
  // предпочтительно поднятое в сессии.
  const unique=[];
  for(const item of candidates){
   const known=unique.find(other=>accessOf(other)===accessOf(item));
   if(known){
    if(item.inSession&&!known.inSession || item.inSession===known.inSession&&item.server===bound?.server)unique.splice(unique.indexOf(known),1,item);
    continue;
   }
   unique.push(item);
  }
  // Секция поставки вытеснена только тогда, когда её закрыл поднятый сервер с той же точкой
  // доступа: привязка уже ведёт на подтверждённого кандидата либо кандидат один и привязка
  // пишется этим же шагом. Привязка на стороннюю инсталляцию доступ поставки не отменяет.
  const available=item=>!listFile||item.inSession;
  const single=unique.length===1&&available(unique[0]);
  const keeper=bound&&unique.some(item=>item.server===bound.server&&available(item))?bound.server
    :(!bound&&single?unique[0].server:null);
  // Привязка уже ведёт на кандидата сверки — менять в карте нечего. Расхождение (привязка на
  // другое имя, а кандидат один) — не автопривязка: запись человека старше этого сверки.
  const alreadyBound=!!bound&&unique.some(item=>item.server===bound.server);
  services.push({
   service,
   displayName:entry.displayName||service,
   description:entry.description||'',
   defaultServer:fallback,
   reference:reference?{name:fallback,...pick(reference)}:null,
   binding:bound?{server:bound.server,level:bound.level}:null,
   bindingKnown,
   server,
   source:bound?bound.level+'/mcpNames':fallback?'defaultServer':'не привязано',
   candidates:unique,
   // Решает человек только там, где кандидатов несколько, точку доступа сверить не с чем или
   // привязка ведёт на не поднятое имя: один кандидат с совпавшей точкой доступа привязывается
   // сразу, согласия не требуется. Один кандидат не отменяет привязку, которую человек сделал
   // на другое имя: такая замена — отдельное решение, а не автопривязка.
   decision:!bindingKnown?'вопрос человеку':unique.length===0?'нет дубля':single?(bound&&!alreadyBound?'перепривязка: подтвердить замену':'автопривязка'):'вопрос человеку',
   // С чем сверялось: имя секции поставки, её адрес (у локального сервера — переменная env вида
   // BITBUCKET_URL, она называется явно) или файл запуска. Без этого «нет дубля» не отличить от
   // «сверять было не с чем».
   match:!reference?'секции поставки в настройках нет':reference.url?'адрес секции поставки'+(reference.urlKey&&reference.urlKey!=='httpUrl'?' ('+reference.urlKey+')':''):'файл запуска секции поставки',
   verified:!!reference,
   inSession:lifted.get(server)?.state==='ready',
   replacedDelivery:keeper?{section:fallback,server:keeper}:null
  });
 }
 const known=new Set();
 for(const entry of Object.values(master.mcpServersAlias||{}))if(entry.defaultServer)known.add(entry.defaultServer);
 for(const item of Object.values(config.mcpNames))known.add(item.server);
 // Запись может называть поднятый сервер напрямую (значение без суффикса -alias): такое имя тоже
 // занято, и его секция не считается лишней — иначе сверка предлагала бы удалить рабочий доступ.
 const literalServers=[...config.taskStores,...config.codeStores]
  .map(entry=>entry&&entry.mcpServer?String(entry.mcpServer):null)
  .filter(name=>name&&!isAlias(name));
 for(const name of literalServers)known.add(name);
 // Имя кандидата занято этим же прогоном: его секция не «без алиаса», а та, что остаётся после
 // чистки. Без этого сверка предлагала бы вырезать выжившую секцию и оставить дубль поставки.
 for(const item of services)for(const cand of item.candidates)known.add(cand.server);
 const displacedSections=services.filter(item=>item.replacedDelivery).map(item=>({service:item.service,...item.replacedDelivery}));
 // Поднятый сервер связан с алиасом, если его имя — привязка алиаса или подтверждённый
 // кандидат сверки: иначе автопривязка выглядела бы как поднятое без алиаса.
 const linked=new Set(services.flatMap(item=>item.candidates.map(item=>item.server)));
 const extraServers=[...lifted.keys()].filter(name=>!known.has(name)&&!linked.has(name)).map(name=>({server:name,...pick(lifted.get(name))}));
 const result={services,displacedSections,extraServers,literalServers,unknownLines:listing.unknown,listFile:listing.file,unusedSections:[...settings.servers.keys()].filter(name=>!known.has(name)),clientSettings:{file:client.file,readable:client.readable,servers:client.servers.size}};
 // Несчитанный файл клиента — не «дублей нет», а «сверяли не по адресу»: у локального сервера
 // тогда остаётся только путь запуска.
 if(!client.readable)result.clientNote='Файл настроек клиента не читается ('+client.file+'), адреса личных серверов неизвестны — сверка идёт по пути запуска.';
 // Неразобранный файл проекта — то же по смыслу: эталон сверки это секция поставки, и без неё
 // вердикт «нет дубля» не подтверждён, а «секции без алиаса» пусты по той же причине.
 if(!settings.readable)result.settingsNote='Файл проектных настроек не читается ('+settings.file+'), секции поставки неизвестны — вердикт «нет дубля» не подтверждён.';
 // Строки клиента, которые разбор не признал сервером, показываются отдельно: их содержимое
 // может быть сервером с другой формой строки, и молчать об этом нельзя.
 if(result.unknownLines.length)result.note='Строки вывода клиента, не разобранные как серверы: '+result.unknownLines.length+'. Проверьте их вручную по выводу mcp list.';
 if(processName){
  const file=`processes/${processName}/PROCESS.md`;
  if(!fs.existsSync(inside(cwd,file))){
   const available=require('../entities/process-catalog').catalog(cwd).processes.map(item=>item.name);
   const close=available.filter(name=>name!==processName).slice(0,12);
   console.error(`процесса «${processName}» в этой копии нет (${file}). Есть: ${close.join(', ')||'ни одного'}`);
   process.exitCode=1;return;
  }
  const resolved=require('../config/config').resolveProcess(cwd,processName,params);
  // Строка запуска перечисляет разрешённые серверы шагов: переопределение параметром
  // <слот>McpServer и прямое имя сервера дают другое имя, чем справочник алиасов.
  const byServer=new Map(resolved.connections.map(item=>[item.mcpServer,item]));
  result.plan={
   process:processName,
   ready:resolved.ready,
   connections:resolved.connections.map(item=>({process:item.process,step:item.step,slot:item.slot,id:item.id,service:item.mcpService,server:item.mcpServer,source:item.mcpSource,literal:!!item.mcpLiteral,tools:[`mcp__${item.mcpServer}__*`]})),
   missing:resolved.missing,
   startLine:byServer.size?`поднять подключения: ${[...byServer.values()].map(item=>`${item.mcpService||'без алиаса'} → ${item.mcpServer} (${item.mcpSource})`).join(', ')}`:null
  };
 }
 return result;
}

function settingsOf(cwd){
 const file=inside(cwd,'.gigacode/settings.json'),servers=new Map();
 // Неразобранный файл — не «секций нет»: без этого различия сверка выдавала бы «нет дубля»
 // там, где сравнивать было не с чем (симметрично файлу настроек клиента).
 if(!fs.existsSync(file))return {servers,readable:true,file};
 let data={};
 try{data=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return {servers,readable:false,file};}
 for(const [name,config]of Object.entries(data.mcpServers||{})){
  // У локального сервера адреса в транспорте нет: его точка доступа лежит в env секции
  // (BITBUCKET_URL и подобные). Адрес HTTP-транспорта первее — его поднимает сам клиент.
  const direct=typeof config.httpUrl==='string'?config.httpUrl.trim():typeof config.url==='string'?config.url.trim():null;
  // Значение доступа иногда записано прямо в URL секции (`https://user:tok3n@host/mcp?token=…`):
  // адрес очищается на входе, как и адреса из файла клиента и из вывода клиента, — иначе он
  // уехал бы в печатную сводку и в сохраняемый --json.
  const address=isUrl(direct)?clientSettings.safeUrl(direct):null;
  const urls=address?[{key:'httpUrl',url:address},...clientSettings.urlsOf(config).filter(item=>item.url!==address)]:clientSettings.urlsOf(config);
  servers.set(name,{url:urls.length?urls[0].url:null,urlKey:urls.length?urls[0].key:null,urls:urls.map(item=>item.url),script:scriptOf(config)});
 }
 return {servers,readable:true,file};
}
// Одна запись на имя: проектная секция, строка файла клиента и поднятый в сессии сервер с одним
// именем — одно подключение. Уровень остаётся там, где имя объявлено впервые, а поднятие в сессии
// помечается отдельным флагом: оно решает, какое имя печатать в строке запуска.
function machinesOf(sections,clientServers,lifted){
 const machines=new Map();
 const put=(name,level,entry)=>{
  if(!machines.has(name))machines.set(name,{server:name,level,url:entry.url||null,urlKey:entry.urlKey||null,urls:[...(entry.urls||[])],script:entry.script||null,state:entry.state||null,inSession:!!entry.inSession});
  return machines.get(name);
 };
 for(const [name,entry]of sections)put(name,'проектный файл',entry);
 for(const [name,entry]of clientServers)put(name,'файл клиента',entry);
 for(const [name,entry]of lifted){
  const known=put(name,'поднят в сессии',entry);
  known.inSession=entry.state==='ready';
  if(entry.state)known.state=entry.state;
  if(isUrl(entry.url)&&!known.urls.includes(entry.url.trim())){
   known.urls.push(entry.url.trim());
   if(!known.url){known.url=entry.url.trim();known.urlKey='httpUrl';}
  }
  if(entry.script&&!known.script)known.script=entry.script;
 }
 return machines;
}
function isUrl(value){return typeof value==='string'&&/^https?:\/\/\S+$/i.test(value.trim());}
function scriptOf(config){
 const args=Array.isArray(config&&config.args)?config.args:[];
 return args.length&&typeof args[0]==='string'?args[0].replace(/\\/g,'/'):null;
}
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
// Одна точка доступа для сведения разных имён одного сервера: набор адресов либо путь внутри .gigacode/mcp.
function accessOf(entry){
 const urls=addresses(entry);
 return urls.length?'url:'+[...new Set(urls)].sort().join(','):'script:'+relativeScript(entry.script||'');
}
function relativeScript(file){
 const value=normalize(file);
 const at=value.lastIndexOf('.gigacode/mcp/');
 return at<0?value:value.slice(at);
}
function normalize(file){return String(file||'').replace(/\\/g,'/').replace(/^\.\//,'');}
function pick(entry){return entry?{url:entry.url||null,urlKey:entry.urlKey||null,script:entry.script||null,state:entry.state||null}:{};}

module.exports={survey,settingsOf,machinesOf,sameAccess,addresses};

const USAGE='Использование: node tools/kit.js access [survey|plan|status] [--list <файл вывода mcp list>] [--client <файл настроек клиента>] [--process <имя> [--params <файл>]] [--json]';

// Все сигналы «сверяли было не с чем»: без них пустой список дублей читается как «дублей нет»,
// хотя сравнение просто не выполнялось. Печатаются в каждом режиме, где есть обычный вывод.
function notesOf(result){
 const list=[];
 if(result.settingsNote)list.push(result.settingsNote);
 if(result.clientNote)list.push(result.clientNote);
 if(result.note)list.push(result.note);
 return list;
}

if(require.main===module){
 const args=process.argv.slice(2),options={};
 let mode='survey';
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(['survey','plan','status'].includes(arg))mode=arg;
  else if(arg==='--list')options.listFile=args[++i];
  else if(arg==='--client')options.clientFile=args[++i];
  else if(arg==='--process'||arg==='--plan')options.plan=args[++i];
  else if(arg==='--params')options.params=JSON.parse(fs.readFileSync(args[++i],'utf8'));
  else if(arg==='--json')options.json=true;
  else{console.error(USAGE);process.exitCode=2;break;}
 }
 if(process.exitCode)return;
 if(mode==='plan'&&!options.plan){console.error('Для access plan нужен --process <имя>\n'+USAGE);process.exitCode=2;return;}
 if(mode==='status'){
  const result=survey(root(),{listFile:options.listFile,clientFile:options.clientFile});
  const status={services:result.services.map(({service,server,source,binding,bindingKnown,inSession,decision})=>({service,server,source,binding,bindingKnown,inSession,decision})),displacedSections:result.displacedSections,extraServers:result.extraServers,literalServers:result.literalServers,unusedSections:result.unusedSections};
  // В статусе остального вывода сверки нет, и молчать про нечитаные файлы здесь вреднее всего:
  // пустой список дублей при непонятных настройках выглядит как порядок.
  for(const key of ['settingsNote','clientNote','note'])if(result[key])status[key]=result[key];
  console.log(options.json?JSON.stringify(status,null,2):[status.services.map(item=>`${item.service} → ${item.server||'—'} (${item.source})`).join('\n'),...notesOf(result)].filter(Boolean).join('\n'));
  return;
 }
 if(options.json||mode==='plan'){
  const result=survey(root(),options);
  console.log(JSON.stringify(result,null,2));
  if(result.plan&&!result.plan.ready)process.exitCode=1;
  return;
 }
 const result=survey(root(),options);
 // «разрешено» — чем алиас обеспечен сейчас (привязка либо секция поставки), и это НЕ то, что
 // пишется в mcpNames: привязывается имя кандидата из колонки «привязать». Пока mcpNames пуст,
 // в «разрешено» всегда defaultServer поставки, и перенести его в mcpNames значит не связать ничего.
 const rows=[['алиас','разрешено','источник','совпадение','привязать','решение']];
 for(const item of result.services)rows.push([item.service,item.server||'—',item.source,item.match,item.candidates.map(c=>c.server).join(', ')||'—',item.decision]);
 const width=rows[0].map((_,i)=>Math.max(...rows.map(row=>String(row[i]).length)));
 for(const row of rows)console.log(row.map((cell,i)=>String(cell).padEnd(width[i])).join('  '));
 // Готовые пары для config/my/config.json: брать их нужно отсюда, а не из колонки «разрешено».
 const bind=result.services.filter(item=>item.decision==='автопривязка').map(item=>`${item.service} → ${item.candidates[0].server}`);
 if(bind.length)console.log(`\nЗаписать в mcpNames: ${bind.join(', ')}`);
 // Уже сделанную привязку сверка не подменяет: замена точки доступа — решение человека,
 // иначе одна совпавшая секция переписывала бы выбор владельца без вопроса.
 const repin=result.services.filter(item=>item.decision==='перепривязка: подтвердить замену');
 if(repin.length)console.log(`Перепривязка требует ответа человека: ${repin.map(item=>`${item.service}: сейчас ${item.binding.server} (${item.binding.level}), кандидат ${item.candidates[0].server}`).join('; ')} — в mcpNames не записывать без его ответа`);
 // Привязка на не поднятое имя не проходит молча: план прогона выдал бы вызов несуществующего сервера.
 const stale=result.services.filter(item=>item.binding&&item.bindingKnown===false);
 if(stale.length)console.log(`Привязки ведут на не поднятое имя: ${stale.map(item=>`${item.service} → ${item.binding.server} (${item.source})`).join(', ')} — подними этот сервер или поправь mcpNames`);
 if(result.displacedSections.length)console.log(`\nВырезать секции поставки: ${result.displacedSections.map(item=>`${item.section} → ${item.server}`).join(', ')} — их закрыл поднятый сервер с той же точкой доступа`);
 if(result.extraServers.length)console.log(`\nПоднято без алиаса: ${result.extraServers.map(item=>item.server).join(', ')}`);
 if(result.literalServers.length)console.log(`Прямые имена серверов в записях конфига (без суффикса -alias): ${result.literalServers.join(', ')} — работают только на этой машине`);
 if(result.unusedSections.length)console.log(`Секции без алиаса: ${result.unusedSections.join(', ')} — не удалять: эти имена не связаны со справочником`);
 for(const line of notesOf(result))console.log(line);
}
