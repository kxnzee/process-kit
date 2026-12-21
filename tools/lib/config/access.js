#!/usr/bin/env node
'use strict';
// Подключения без дублей: какое объявленное на машине подключение отвечает каждому имени
// справочника mcpServersAlias, чем это подтверждено и что требует решения человека.
// Источник по умолчанию — сохранённые настройки: проектный .gigacode/settings.json и файл настроек
// клиента (integrations/client-servers.js). Привязка (`access apply`) поднят ли сервер спрашивает у
// клиента живым вызовом; интерфейс ищется по месту установки, а не по имени из PATH, потому что в
// PATH рядом лежит запускач другой сборки (integrations/client-cli.js). Сверка остаётся на сохранённом
// ответе клиента (--list) и добавляет из него то, чего в настройках нет: сервер поднят или сломан.
// Подтверждение подключения берётся из файла подтверждений клиента.
// Значения доступов не читаются и не печатаются ниоткуда: из настроек берутся только имена, адреса
// и переменные env с окончанием _URL (integrations/client-settings.js).
const fs=require('node:fs'),path=require('node:path');
const {workspaceRoot,currentBranch,GitReadError}=require('../git/read'),{inside}=require('../core/safe-path'),{loadConfig,loadMaster,isAlias,isBindingName}=require('../config/config');
const mcpList=require('../integrations/mcp-list');
const {relativeScript}=mcpList;
const clientSettings=require('../integrations/client-settings');
const clientServers=require('../integrations/client-servers');

function survey(cwd,{listFile=null,liveList=null,service:scope=null,plan:processName=null,params={},clientFile=null,profile=null,init=false,savedList=null}={},branch=currentBranch(cwd)){
 const personal=branch==='my';
 const master=loadMaster(cwd),config=loadConfig(cwd),settings=settingsOf(cwd);
 const listing=liveList||savedList||(listFile?{file:listFile,...mcpList.parse(fs.readFileSync(path.resolve(cwd,listFile),'utf8'))}:null);
 const hasClient=!!listing,diagnostic=!!liveList&&!init&&!scope;
 const external=new Set(Object.values(config.mcpNames).map(binding=>binding.server));
 const lifted=mcpList.byName(listing||{servers:[]},settings.servers,external);
 // У новых кандидатов учитываем пробелы перед заглушкой, не меняя чтение старых имён.
 const canBind=name=>isBindingName(name?.trimStart());
 const ambiguousUrls=new Set(),ambiguousScripts=new Set();
 const conflictingUrls=new Set(),conflictingNames=new Set();
 for(const [name,row]of lifted){
  if(!canBind(name))continue;
  if(!row.conflictingUrls?.size)continue;
  for(const url of row.conflictingUrls)ambiguousUrls.add(url);
  // При конфликте статусов или команд запуска набор адресов тоже может быть непустым.
  // Разные адреса одного имени отмечаем отдельно, только для затронутых подключений.
  const project=settings.servers.get(name);
  if(row.conflictingUrls.size>1||(project?.urls.length&&
     [...row.conflictingUrls].some(url=>!project.urls.includes(url)))){
   conflictingNames.add(name);
   for(const url of row.conflictingUrls)conflictingUrls.add(url);
  }
 }
 const unknownState=name=>listing?.unknownNames?.has(name)||lifted.get(name)?.state===null;
 // Имена и точки доступа личных серверов лежат в файле настроек клиента. Если он недоступен и
 // живого снимка нет, сравнивать не с чем: сопоставление пропускается открыто, а не молча как
 // «дублей нет».
 const client=clientServers.inventory(cwd,{clientFile,profile});
 const matched=client.readable||hasClient;
 // Одно имя может быть объявлено в проектном файле, в файле клиента и поднято в сессии — это одно
 // подключение, поэтому сведения о нём сливаются в одну запись. Имя из вывода клиента получает
 // адрес из файла настроек клиента: локальный stdio-сервер в выводе адреса не показывает.
 const machines=machinesOf(settings.servers,client.servers,lifted);
 const eligible=[...machines.values()].filter(item=>canBind(item.server));
 const unresolved=new Set(eligible.filter(item=>(item.inSession||unknownState(item.server))&&!addresses(item).length).map(item=>item.server));
 const services=[],aliases=master.mcpServersAlias||{};
 const defaults=new Set(Object.values(aliases).flatMap(entry=>addresses(settings.servers.get(entry.defaultServer))));
 const conflicts=new Set();
 if(init||scope||listFile||diagnostic)for(const item of eligible){
  const profile=client.servers.get(item.server);
  if(!profile||settings.servers.has(item.server))continue;
  if(!consistentEndpoint(item,profile,lifted.get(item.server),defaults)){
   conflicts.add(item.server);
   // Чужой URL из ответа не отменяет совпадение исходного скрипта профиля.
   if(profile.script&&!profile.url)ambiguousScripts.add(relativeScript(profile.script));
  }
 }
 // Сохраняем неоднозначность до группировки нескольких имён с одной точкой доступа.
 const withUrls=new Set();
 for(const item of eligible)if(unknownState(item.server)||conflicts.has(item.server)||lifted.get(item.server)?.unknownCommand){
  const urls=addresses(item);
  if(urls.length)withUrls.add(item.server);
  for(const url of urls)ambiguousUrls.add(url);
  if(!urls.length&&item.script)ambiguousScripts.add(relativeScript(item.script));
 }
 // После объединения противоречивых строк у имени нет единственного пути запуска.
 const rememberScript=row=>{
  if(row.script&&!withUrls.has(row.name))ambiguousScripts.add(relativeScript(row.script));
 };
 for(const row of listing?.servers||[]){
  if(canBind(row.name)&&(unknownState(row.name)||conflicts.has(row.name)))rememberScript(row);
 }
 for(const row of listing?.uncertain||[]){
  if(!canBind(row.name))continue;
  if(row.named&&!client.readable&&!machines.has(row.name)&&!row.conflictingUrls?.size)unresolved.add('строка '+row.lineNumber);
  if(!row.conflictingUrls?.size)continue;
  for(const url of row.conflictingUrls)ambiguousUrls.add(url);
  rememberScript(row);
 }
 for(const [service,entry]of Object.entries(aliases)){
  const fallback=entry.defaultServer||null,own=fallback?settings.servers.get(fallback):null;
  const bound=config.mcpNames[service]||null,server=bound?bound.server:fallback;
  // После очистки секции поставки сравниваем по единственному адресу привязанного
  // сервера в профиле. У разных контуров может быть один и тот же скрипт запуска.
  const selected=!init&&!own&&settings.readable&&bound&&!settings.servers.has(server)&&client.servers.get(server);
  const fromProfile=selected&&new Set(addresses(selected)).size===1&&!conflicts.has(server);
  const reference=own&&(own.url||own.script)?{name:fallback,...own}:
   fromProfile?{name:server,...selected}:null;
  // Привязка обязана вести на имя, которое машина знает: проектная секция, имя из файла настроек
  // клиента или поднятый в сессии сервер. Имя из mcpNames, которого там нет, уходит в план как
  // вызов mcp__<несуществующего>__* и не вытесняет секцию поставки.
  const bindingKnown=!bound||machines.has(bound.server);
  // Кандидаты — только совпавшие по адресу или по пути скрипта. Совпадение имени без адреса
  // кандидатом не считается: у meta и meta-anything имя похоже, а точка доступа другая.
  const byAccess=new Map();
  for(const item of eligible){
   if(conflicts.has(item.server)||lifted.get(item.server)?.unknownCommand)continue;
   if(init&&(!client.servers.has(item.server)||settings.servers.has(item.server)))continue;
   if(item.server===fallback||!sameAccess(item,reference))continue;
   if(fromProfile){
    const candidate=client.servers.get(item.server);
    if(settings.servers.has(item.server)||new Set(addresses(candidate)).size!==1||!sameAccess(candidate,reference))continue;
   }
   // Снимок описывает прошлый запуск. Он не должен добавлять адрес для записи.
   if(savedList&&!sameAccess(settings.servers.get(item.server)||client.servers.get(item.server),reference))continue;
   // В профиле за разными именами могут стоять разные учётные записи.
   const personalName=(scope===service||diagnostic)&&client.servers.has(item.server)&&!settings.servers.has(item.server);
   const key=init||personalName?item.server:accessOf(item),known=byAccess.get(key);
   if(!known||preferCandidate(item,known,bound?.server))byAccess.set(key,item);
  }
  const state=lifted.get(server)?.state,project=lifted.get(fallback);
  // Вернуться к проектному серверу можно только по выбору человека и по живой сверке.
  const unavailable=state==='failed'||!lifted.has(server);
  if(scope===service&&liveList&&bound?.level==='my'&&unavailable&&canBind(fallback)&&own&&reference&&project?.state==='ready'){
   byAccess.set(fallback,machines.get(fallback));
  }
  const unique=Array.from(byAccess.values(),item=>({server:item.server,level:item.level,...pick(item),declared:item.declared,inSession:item.inSession}));
  // При установке учитываем все совпадения из профиля. Запуск одного из двух
  // серверов не делает его однозначным выбором.
  const ready=unique.filter(item=>item.inSession);
  const declared=unique.filter(item=>item.declared);
  const inSession=state==='ready';
  const approval=client.approvalOf(server,settings.servers.has(server));
  const usable=init||savedList||!ready.length?declared:ready;
  // Для удаления работающей проектной секции нужен живой ответ о запуске замены.
  const canReplaceDefault=item=>project?.state!=='ready'||(liveList&&item.inSession);
  const points=addresses(reference);
  const ambiguous=points.length?points.some(url=>ambiguousUrls.has(url)):
   !!reference?.script&&ambiguousScripts.has(relativeScript(reference.script));
  const unknownProject=own&&(unknownState(fallback)||ambiguous);
  const boundCandidate=bound&&usable.find(item=>item.server===bound.server&&canReplaceDefault(item));
  let decision='нет дубля';
  if(!matched)decision='сопоставление пропущено';
  else if(!personal)decision=bound&&bindingKnown?'привязка сохранена':usable.length?'найдено совпадение':'нет дубля';
  else if(init&&bound)decision=bindingKnown?'привязка сохранена':'привязка ведёт на неизвестное имя';
  else if(init&&usable.length>1)decision='вопрос человеку';
  else if(init&&usable.length===1)decision=canReplaceDefault(usable[0])?'автопривязка':'оставить сервер поставки';
  // Диагностическая сверка сохраняет вопрос о нескольких совпадениях, но не предлагает автозамену рабочего сервера.
  else if(inSession&&(!listFile||bound||usable.length===1))decision=bound?'привязка сохранена':'оставить сервер поставки';
  else if((scope===service||listFile||diagnostic)&&unknownState(server))decision='проверить статус клиента';
  else if(liveList&&state==='pending-approval'&&!ready.length)decision='ожидает подтверждения';
  else if(bound&&bindingKnown&&(!liveList||!ready.length))decision='привязка сохранена';
  // Не выбираем другую учётную запись только из-за непонятного ответа по первой.
  else if((scope===service||listFile||diagnostic)&&ambiguous)decision='проверить статус клиента';
  else if(bound&&usable.length)decision='перепривязка: подтвердить замену';
  else if(usable.length===1)decision='автопривязка';
  else if(usable.length>1)decision='вопрос человеку';
  else if(liveList&&(scope===service||bound||lifted.has(server)))decision='проверить подключение';
  else if(bound)decision='привязка ведёт на неизвестное имя';
  else if(unique.length)decision='кандидат не объявлен в настройках';
  const replacement=decision==='автопривязка'?usable[0]:boundCandidate;
  if(init&&replacement&&(unknownProject||unknownState(replacement.server)))decision='проверить статус клиента';
  // Неизвестный адрес может скрывать второй вариант при недоступном профиле.
  const unresolvedServers=personal&&!client.readable&&reference&&['проверить подключение','автопривязка'].includes(decision)
   ?[...unresolved].filter(name=>!ready.some(candidate=>candidate.server===name)):[];
  if(scope===service)for(const name of conflicts){
   if(server===name||(!inSession&&sameAccess(machines.get(name),reference)))unresolvedServers.push(name);
  }
  if(unresolvedServers.length)decision='недостаточно данных для сопоставления';
  let listReason;
  if(decision==='проверить статус клиента'){
   const addressConflict=conflictingNames.has(server)||conflictingNames.has(fallback)||
    points.some(url=>conflictingUrls.has(url))||unique.some(item=>conflictingNames.has(item.server));
   listReason=addressConflict?'conflicting-addresses':'unknown-server-status';
  }
  const choices=personal?usable.map(item=>item.server):[];
  const target=decision==='автопривязка'||(decision==='перепривязка: подтвердить замену'&&choices.length===1)?choices[0]:null;
  const keeper=personal&&matched&&!unknownProject&&decision!=='проверить статус клиента'&&(boundCandidate?.server||(decision==='автопривязка'?target:null));
  services.push({
   service,
   displayName:entry.displayName||service,
   description:entry.description||'',
   defaultServer:fallback,
   reference:reference?{name:reference.name,...pick(reference)}:null,
   binding:bound?{server:bound.server,level:bound.level}:null,
   bindingKnown,
   server,
   source:bound?bound.level+'/mcpNames':fallback?'defaultServer':'не привязано',
   candidates:unique,
   unresolvedServers,
   decision,choices,target,
   ...(listReason?{listReason}:{}),
   // С чем сверялось: имя секции поставки, её адрес (у локального сервера — переменная env вида
   // BITBUCKET_URL, она называется явно) или файл запуска. Без этого «нет дубля» не отличить от
   // «сверять было не с чем».
   match:!reference?'секции поставки в настройках нет':fromProfile?'адрес выбранного сервера в профиле':reference.url?'адрес секции поставки'+(reference.urlKey&&reference.urlKey!=='httpUrl'?' ('+reference.urlKey+')':''):'файл запуска секции поставки',
   verified:!!reference&&matched,
   // Чем подтверждено состояние: настройки ничего не говорят о подъёме сервера, поэтому поле
   // остаётся 'config', пока не передан ответ клиента.
   evidence:hasClient?'client':'config',
   declared:machines.has(server)&&!!machines.get(server).declared,
   inSession,
   approval,
   // Вытеснить можно только ту секцию поставки, что ещё лежит в настройках копии: после чистки
   // имени нет, и «подлежит удалению» для него было бы неправдой.
   replacedDelivery:keeper&&own?{section:fallback,server:keeper}:null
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
 // Проверяем все обращения после предложенных привязок, прежде чем рекомендовать удаление секции.
 const usedServers=new Set([...literalServers,...Object.values(config.mcpNames).map(item=>item.server)]);
 for(const item of services){
  usedServers.add((!scope||scope===item.service)&&item.decision==='автопривязка'?item.target:item.server);
 }
 for(const item of services){
  if(item.replacedDelivery&&usedServers.has(item.replacedDelivery.section))item.replacedDelivery=null;
 }
 const displacedSections=services.filter(item=>item.replacedDelivery).map(item=>({service:item.service,...item.replacedDelivery}));
 // Поднятый сервер связан с алиасом, если его имя — привязка алиаса или подтверждённый
 // кандидат сверки: иначе автопривязка выглядела бы как поднятое без алиаса.
 const linked=new Set(services.flatMap(item=>item.candidates.map(item=>item.server)));
 const extraServers=[...lifted.keys()].filter(name=>!known.has(name)&&!linked.has(name)).map(name=>({server:name,...pick(lifted.get(name))}));
 // Серверы, объявленные в профиле клиента и не связанные ни с одним алиасом: они участвуют в сверке
 // дублей, а в отчёте остаются счётчиком — список личной настройки копии уезжать не должен.
 const unlinkedClientServers=[...client.servers.keys()].filter(name=>!known.has(name)&&!linked.has(name));
 const result={services,displacedSections,extraServers,unlinkedClientServers,literalServers,unknownLines:listing?listing.unknown:[],listFile:listing?listing.file:null,unusedSections:[...settings.servers.keys()].filter(name=>!known.has(name)),clientSettings:{file:client.file,readable:client.readable,servers:client.servers.size},approvals:{file:client.approvals.file,readable:client.approvals.readable},evidence:hasClient?'client':'config',matched};
 // Несчитанный файл клиента — не «дублей нет», а «сверяли было не с чем»: личных серверов тогда
 // просто не видно, и шаг сопоставления пропускается с предупреждением.
 if(!matched)result.clientNote='Файл настроек клиента не читается ('+client.file+'): имена и адреса личных серверов неизвестны, сопоставление подключений пропущено. Проверьте настройки GigaCode и повторите сверку либо передайте сохранённый ответ клиента (--list).';
 else if(!client.readable)result.clientNote='Файл настроек клиента не читается ('+client.file+'), адреса личных серверов взяты только из ответа клиента: локальный сервер без адреса в нём не опознаётся.';
 // Без файла подтверждений не видно, ждёт ли клиент согласия на проектные секции; это не «всё
 // подтверждено», а «признак недоступен».
 if(!client.approvals.readable&&settings.servers.size)result.approvalsNote='Файл подтверждений клиента не читается ('+client.approvals.file+'), ожидает ли сервер подтверждения — не видно.';
 if(!personal)result.ownershipNote=/^team-[a-z0-9]+$/.test(branch)
  ?'Командные подключения задаёт владелец в config/team/config.json. Для личной привязки откройте свою копию в ветке my.'
  :'Для личной привязки откройте свою копию в ветке my. Здесь доступна только сверка.';
 // Неразобранный файл проекта — то же по смыслу: эталон сверки это секция поставки, и без неё
 // вердикт «нет дубля» не подтверждён, а «секции без алиаса» пусты по той же причине.
 if(!settings.readable)result.settingsNote='Файл настроек копии не читается ('+settings.file+'): секции поставки неизвестны — вердикт «нет дубля» не подтверждён, а доступ поставки не работает; восстановите файл из поставки.';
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

// Сведения из профиля и сессии одного имени не должны объединять два контура.
function consistentEndpoint(item,profile,row,defaults){
 const configured=addresses(profile),live=row?.url;
 if(profile.script&&mcpList.scriptMismatch(row,profile))return false;
 if(mcpList.transportMismatch(row,profile))return false;
 if(live&&configured.length&&!configured.includes(live))return false;
 const matches=new Set(addresses(item).filter(url=>defaults.has(url)));
 if(live)matches.add(live);
 return matches.size<=1;
}

function settingsOf(cwd){
 return clientSettings.endpoints(inside(cwd,'.gigacode/settings.json'));
}
// Одна запись на имя: проектная секция, строка файла клиента и поднятый в сессии сервер с одним
// именем — одно подключение. Уровень остаётся там, где имя объявлено впервые, а поднятие в сессии
// помечается отдельным флагом: оно решает, какое имя печатать в строке запуска.
function machinesOf(sections,clientServers,lifted){
 const machines=new Map();
 const put=(name,level,entry)=>{
  if(!machines.has(name))machines.set(name,{server:name,level,url:entry.url||null,urlKey:entry.urlKey||null,urls:[...(entry.urls||[])],script:entry.script||null,state:entry.state||null,declared:!!entry.declared,inSession:!!entry.inSession});
  return machines.get(name);
 };
 for(const [name,entry]of sections)put(name,'проектный файл',{...entry,declared:true});
 for(const [name,entry]of clientServers)put(name,'файл клиента',{...entry,declared:true});
 for(const [name,entry]of lifted){
  const known=put(name,'поднят в сессии',entry);
  known.inSession=entry.state==='ready';
  if(entry.state)known.state=entry.state;
  // Проектную секцию сопоставляем только по её собственной точке доступа.
  if(sections.has(name))continue;
  if(isUrl(entry.url)&&!known.urls.includes(entry.url.trim())){
   known.urls.push(entry.url.trim());
   if(!known.url){known.url=entry.url.trim();known.urlKey='httpUrl';}
  }
  if(entry.script&&!known.script)known.script=entry.script;
 }
 return machines;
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
// Одна точка доступа для сведения разных имён одного сервера: набор адресов либо путь внутри .gigacode/mcp.
function accessOf(entry){
 const urls=addresses(entry);
 return urls.length?'url:'+JSON.stringify([...new Set(urls)].sort()):'script:'+relativeScript(entry.script||'');
}
function preferCandidate(candidate,previous,boundServer){
 if(candidate.inSession!==previous.inSession)return candidate.inSession;
 return candidate.server===boundServer;
}
function pick(entry){return entry?{url:entry.url||null,urlKey:entry.urlKey||null,script:entry.script||null,state:entry.state||null}:{};}

module.exports={survey,settingsOf,machinesOf,sameAccess,addresses};

const USAGE='Установка: node tools/kit.js access apply --init [--cli <файл>]\nНастройка: node tools/kit.js access apply --service <алиас> [--reply] [--select <сервер>] [--cli <файл>] [--list <файл>]\nСверка: node tools/kit.js access [survey|plan|status] [--list <файл вывода mcp list>] [--client <файл настроек клиента>] [--process <имя> [--params <файл>]] [--json]';


// Слои свидетельства: поднят ли сервер — видно только в ответе клиента, ждёт ли секция согласия —
// в файле подтверждений, остальное остаётся объявленной настройкой.
function stateWord(item){
 if(item.inSession)return 'поднят';
 if(item.approval==='no-record')return 'ожидает подтверждения';
 if(item.approval==='rejected')return 'отклонён';
 if(item.approval==='unreadable')return 'подтверждение не видно';
 // Имя не объявлено ни в настройках копии, ни в файле клиента: назвать его «объявлен» значило бы
 // выдать строку из mcpNames за подключение, которое эта машина знает.
 if(!item.declared)return 'имя не объявлено';
 return item.evidence==='client'?'не поднят':'объявлен';
}

// Все сигналы «сверяли было не с чем»: без них пустой список дублей читается как «дублей нет»,
// хотя сравнение просто не выполнялось. Печатаются в каждом режиме, где есть обычный вывод.
function notesOf(result){
 const list=[];
 if(result.ownershipNote)list.push(result.ownershipNote);
 if(result.settingsNote)list.push(result.settingsNote);
 if(result.clientNote)list.push(result.clientNote);
 if(result.approvalsNote)list.push(result.approvalsNote);
 if(result.note)list.push(result.note);
 return list;
}

async function main(){
 const args=process.argv.slice(2),options={};
 const mode=['survey','plan','status','apply'].includes(args[0])?args.shift():'survey';
 const flags={'--list':'listFile','--client':'clientFile','--cli':'cli','--service':'service','--select':'select','--process':'plan','--plan':'plan','--params':'params'};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--json')options.json=true;
  else if(arg==='--init'&&mode==='apply')options.init=true;
  else if(arg==='--reply'&&mode==='apply')options.reply=true;
  else if(Object.hasOwn(flags,arg)&&args[i+1]&&!args[i+1].startsWith('--')){
   const value=args[++i];
   if(arg==='--params'){
    try{options.params=JSON.parse(fs.readFileSync(value,'utf8'));}
    catch(error){
     console.error(error instanceof SyntaxError?'Проверьте формат JSON в файле --params':'Не удалось прочитать файл --params');
     process.exitCode=2;return;
    }
    if(!options.params||typeof options.params!=='object'||Array.isArray(options.params)){
     console.error('В файле --params нужен объект JSON');process.exitCode=2;return;
    }
   }else options[flags[arg]]=value;
  }else{console.error(USAGE);process.exitCode=2;return;}
 }
 if(mode==='apply'){
  const invalidTarget=options.init?(options.service||options.select||options.reply||options.listFile):!options.service;
  if(invalidTarget||options.clientFile||options.plan||options.params||(options.reply&&options.json)){console.error(USAGE);process.exitCode=2;return;}
  const result=await require('./access-apply').apply(process.cwd(),options,survey);
  if(result.ok===false)process.exitCode=1;
  if(options.reply&&result.summary&&['finish-setup','unavailable'].includes(result.nextAction)){
   console.log(result.summary);
  }else console.log(JSON.stringify(result,null,2));
  return;
 }
 if(options.select||options.service||options.cli){console.error(USAGE);process.exitCode=2;return;}
 if(mode==='plan'&&!options.plan){console.error('Для access plan нужен --process <имя>\n'+USAGE);process.exitCode=2;return;}
 const cwd=workspaceRoot(process.cwd());
 if(mode==='status'){
  const result=survey(cwd,{listFile:options.listFile,clientFile:options.clientFile});
  const status={services:result.services.map(({service,server,source,binding,bindingKnown,evidence,approval,inSession,decision})=>({service,server,source,binding,bindingKnown,evidence,approval,inSession,decision})),displacedSections:result.displacedSections,extraServers:result.extraServers,literalServers:result.literalServers,unusedSections:result.unusedSections,evidence:result.evidence};
  // В статусе остального вывода сверки нет, и молчать про нечитаные файлы здесь вреднее всего:
  // пустой список дублей при непонятных настройках выглядит как порядок.
  for(const key of ['ownershipNote','settingsNote','clientNote','approvalsNote','note'])if(result[key])status[key]=result[key];
  console.log(options.json?JSON.stringify(status,null,2):[status.services.map(item=>`${item.service} → ${item.server||'—'} (${item.source})`).join('\n'),...notesOf(result)].filter(Boolean).join('\n'));
  return;
 }
 if(options.json||mode==='plan'){
  const result=survey(cwd,options);
  console.log(JSON.stringify(result,null,2));
  if(result.plan&&!result.plan.ready)process.exitCode=1;
  return;
 }
 const result=survey(cwd,options);
 // «разрешено» — чем алиас обеспечен сейчас (привязка либо секция поставки), и это НЕ то, что
 // пишется в mcpNames: привязывается имя кандидата из колонки «привязать». Пока mcpNames пуст,
 // в «разрешено» всегда defaultServer поставки, и перенести его в mcpNames значит не связать ничего.
 const rows=[['алиас','разрешено','источник','состояние','совпадение',result.ownershipNote?'доступные совпадения':'привязать','решение']];
 for(const item of result.services){
  let target='—';
  if(result.ownershipNote)target=item.candidates.filter(candidate=>candidate.inSession||candidate.declared).map(candidate=>candidate.server).join(', ')||'—';
  else if(item.decision==='автопривязка'||item.decision==='перепривязка: подтвердить замену')target=item.target||item.choices.join(', ');
  else if(item.decision==='вопрос человеку')target=item.choices.join(', ');
  rows.push([item.service,item.server||'—',item.source,stateWord(item),item.match,target,item.decision]);
 }
 const width=rows[0].map((_,i)=>Math.max(...rows.map(row=>String(row[i]).length)));
 for(const row of rows)console.log(row.map((cell,i)=>String(cell).padEnd(width[i])).join('  '));
 // Готовые пары для config/my/config.json: брать их нужно отсюда, а не из колонки «разрешено».
 const bind=result.services.filter(item=>item.decision==='автопривязка').map(item=>`${item.service} → ${item.target}`);
 if(bind.length)console.log(`\nПривязки для access apply: ${bind.join(', ')}`);
 // Уже сделанную привязку сверка не подменяет: замена точки доступа — решение человека,
 // иначе одна совпавшая секция переписывала бы выбор владельца без вопроса.
 const repin=result.services.filter(item=>item.decision==='перепривязка: подтвердить замену');
 if(repin.length)console.log(`Перепривязка требует ответа человека: ${repin.map(item=>`${item.service}: сейчас ${item.binding.server} (${item.binding.level}), кандидаты ${item.choices.join(', ')}`).join('; ')} — в mcpNames не записывать без его ответа`);
 // Привязка на имя, которого машина не знает, не проходит молча: план прогона выдал бы вызов
 // несуществующего сервера. Когда настроек клиента не видно, имя проверить нечем и такое
 // утверждение было бы выдумкой — об этом уже говорит предупреждение о пропуске сопоставления.
 const stale=result.matched?result.services.filter(item=>item.binding&&item.bindingKnown===false):[];
 if(stale.length)console.log(`Привязки ведут на неизвестное машине имя: ${stale.map(item=>`${item.service} → ${item.binding.server} (${item.source})`).join(', ')} — проверь настройки подключений`);
 if(result.displacedSections.length)console.log(`\nСекции поставки перекрываются: ${result.displacedSections.map(item=>`${item.section} → ${item.server}`).join(', ')} — на ту же точку доступа объявлен другой сервер; привязка вырезает такую секцию и сохраняет её копию в .gigacode/state/`);
 if(result.extraServers.length)console.log(`\nПоднято без алиаса: ${result.extraServers.map(item=>item.server).join(', ')}`);
 if(result.unlinkedClientServers.length)console.log(`Личных серверов в настройках клиента без связи со справочником: ${result.unlinkedClientServers.length} — имена в --json, они участвуют в сверке дублей`);
 if(result.literalServers.length)console.log(`Прямые имена серверов в записях конфига (без суффикса -alias): ${result.literalServers.join(', ')} — работают только на этой машине`);
 if(result.unusedSections.length)console.log(`Секции без алиаса: ${result.unusedSections.join(', ')} — не удалять: эти имена не связаны со справочником`);
 if(result.evidence==='config')console.log('Состояние взято из настроек: поднят ли сервер — здесь не видно; проверяют это прямой запуск сервера (mcp-check --probe) и живое чтение системы.');
 for(const line of notesOf(result))console.log(line);
}

if(require.main===module)main().catch(error=>{
 const summary=error instanceof GitReadError?error.message:'Не удалось сверить подключения по настройкам копии и входным файлам.';
 if(process.argv.includes('--json')||process.argv[2]==='plan'){
  console.log(JSON.stringify({ok:false,nextAction:'check-setup',reason:error instanceof GitReadError?error.issue:'survey-failed',
   operation:error instanceof GitReadError?error.operation:'access-survey',summary}));
 }else console.error(summary);
 process.exitCode=1;
});
