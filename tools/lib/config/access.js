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
// Адреса и путь запуска сверяются внутри client-settings.js. В сводке нет
// содержимого секций, аргументов запуска или произвольного вывода клиента.
const fs=require('node:fs'),path=require('node:path');
const {workspaceRoot}=require('../git/read'),{inside}=require('../core/safe-path'),{loadConfig,isAlias,isBindingName}=require('./config');
const {todo}=require('./setup-gaps');
const mcpList=require('../integrations/mcp-list');
const clientSettings=require('../integrations/client-settings');
const {relativeScript,sameAccess,addresses}=clientSettings;
const clientServers=require('../integrations/client-servers');

function survey(cwd,{listFile=null,liveList=null,savedList=null,service:scope=null,plan:processName=null,params={},
 clientFile=null,client=clientServers.inventory(cwd,{clientFile}),config=loadConfig(cwd),settings=settingsOf(cwd)}={}){
 const listing=liveList||savedList||(listFile?{file:listFile,...mcpList.parse(fs.readFileSync(path.resolve(cwd,listFile),'utf8'))}:null);
 const hasClient=!!listing;
 const lifted=mcpList.byName(listing||{servers:[]});
 // Имена и точки доступа личных серверов лежат в файле настроек клиента. Если он недоступен и
 // живого снимка нет, сравнивать не с чем: сопоставление пропускается открыто, а не молча как
 // «дублей нет».
 const matched=client.readable||hasClient;
 // У одного имени может быть два разных объявления. В таком случае запуск не подтверждён.
 const machines=machinesOf(settings.servers,client.servers,lifted);
 const services=[],aliases=Object.entries(config.mcpServersAlias);
 const approvalOf=name=>client.approvalOf(name,settings.servers.has(name));
 // Фильтр только для новых привязок. В имени сервера подчёркивание тоже разделяет слова.
 const canBind=name=>isBindingName(name)&&!todo(name.replaceAll('_','-'))&&
  !settings.excluded?.has(name)&&!client.excluded?.has(name);
 for(const [service,entry]of aliases){
  if(scope&&scope!==service)continue;
  const fallback=entry.defaultServer||null,own=settings.servers.get(fallback);
  const bound=config.mcpNames[service],server=bound?.server||fallback,current=machines.get(server);
  const bindingKnown=!bound||!!current;
  // После очистки поставки остаётся адрес привязки или путь запуска сервера без адреса.
  const selected=bound&&current?.declared&&current.urls.length<=1?current:null;
  const source=own||selected;
  const reference=source&&!source.invalid&&(source.url||source.script)?source:null;
  let match='нет данных для сверки';
  if(reference){
   match=(reference.url?'адрес ':'файл запуска ')+(own?'секции поставки':'привязки');
   if(own&&reference.urlKey&&reference.urlKey!=='httpUrl')match+=' ('+reference.urlKey+')';
  }
  const approval=approvalOf(server),inSession=!!current?.inSession;
  const approvalNeeded=clientServers.approvalNeeded(approval,liveList&&current?.state,current);
  // Совпавший адрес указывает на систему. У разных имён могут быть разные учётные записи.
  const matching=[...machines.values()].filter(item=>item.server!==fallback&&
   canBind(item.server)&&sameAccess(item,reference));
  const project=machines.get(fallback);
  // Ожидающий дубль сам по себе не отменяет только что записанный выбор.
  if(liveList&&scope&&bound&&server!==fallback&&own&&canBind(fallback)){
   const unavailable=approval==='rejected'||!current?.declared||current.state==='failed';
   const canReturn=project.state==='ready'?unavailable||!current?.state:project.state==='pending-approval'&&unavailable;
   if(canReturn)matching.push(project);
  }
  const candidates=matching.map(item=>({server:item.server,level:item.level,...pick(item),
   approval:approvalOf(item.server),declared:item.declared,inSession:item.inSession}));
  const usable=candidates.filter(item=>item.server!==server&&item.approval!=='rejected'&&item.declared);
  const choices=usable.map(item=>item.server);
  const ambiguous=matching.some(item=>item.invalid||item.conflict||liveList&&item.inSession&&!item.declared);
  let decision='нет дубля';
  if(!matched)decision='сопоставление пропущено';
  else if(current?.invalid||current?.conflict)decision='проверить статус клиента';
  else if(approval==='rejected'){
   // Отказ относится к одному имени. Другой сервер человек может выбрать явно.
   decision=!choices.length?'запуск отклонён':ambiguous?'проверить статус клиента':'вопрос человеку';
  }
  else if(liveList&&inSession)decision=bound?'привязка сохранена':'оставить сервер поставки';
  else if(bound&&bindingKnown&&(!liveList||!usable.some(item=>item.inSession||item.state==='pending-approval')||current.state==='pending-approval'))decision='привязка сохранена';
  else if(ambiguous)decision='проверить статус клиента';
  else if(bound)decision=choices.length?'перепривязка: подтвердить замену':'привязка ведёт на неизвестное имя';
  else if(choices.length>1)decision='вопрос человеку';
  else if(choices.length===1&&usable[0].state!=='failed')decision='автопривязка';
  else if(candidates.length&&!candidates.some(item=>item.declared))decision='кандидат не объявлен в настройках';
  const target=decision==='автопривязка'?choices[0]:null;
  // Удаление возможно только после записи и живой проверки именно действующей замены.
  const replaced=liveList&&own&&bound&&inSession&&current.declared&&approval!=='rejected'&&
   !ambiguous&&!project.conflict&&matching.includes(current);
  services.push({
   service,
   displayName:entry.displayName||service,
   description:entry.description||'',
   defaultServer:fallback,
   reference:reference?{name:own?fallback:server,...pick(reference)}:null,
   binding:bound?{server:bound.server,level:bound.level}:null,
   bindingKnown,
   server,
   source:bound?bound.level+'/mcpNames':fallback?'defaultServer':'не привязано',
   candidates,
   decision,choices,target,
   match,
   verified:!!reference&&matched,
   // Чем подтверждено состояние: настройки ничего не говорят о подъёме сервера, поэтому поле
   // остаётся 'config', пока не передан ответ клиента.
   evidence:hasClient?'client':'config',
   declared:!!current?.declared,
   inSession,
   approval,approvalNeeded,
   replacedDelivery:replaced?{section:fallback,server}:null
  });
 }
 const known=new Set();
 for(const [,entry]of aliases)if(entry.defaultServer)known.add(entry.defaultServer);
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
 // Проверяем реальные обращения всех уровней, включая прямые имена и другие алиасы.
 const usedServers=new Set([...literalServers,...Object.values(config.mcpNames).map(item=>item.server),
  ...aliases.map(([name,entry])=>config.mcpNames[name]?.server||entry.defaultServer)]);
 for(const item of services){
  if(item.replacedDelivery&&usedServers.has(item.replacedDelivery.section))item.replacedDelivery=null;
 }
 const displacedSections=services.filter(item=>item.replacedDelivery).map(item=>({service:item.service,...item.replacedDelivery}));
 const extraServers=[...lifted.keys()].filter(name=>!known.has(name)).map(name=>({server:name,...pick(lifted.get(name))}));
 // Серверы, объявленные в профиле клиента и не связанные ни с одним алиасом: они участвуют в сверке
 // дублей, а в отчёте остаются счётчиком — список личной настройки копии уезжать не должен.
 const unlinkedClientServers=[...client.servers.keys()].filter(name=>!known.has(name));
 const result={services,displacedSections,extraServers,unlinkedClientServers,literalServers,unknownLines:listing?listing.unknown:[],listFile:listing?listing.file:null,unusedSections:[...settings.servers.keys()].filter(name=>!known.has(name)),clientSettings:{file:client.file,readable:client.readable,servers:client.servers.size},approvals:{file:client.approvals.file,readable:client.approvals.readable},evidence:hasClient?'client':'config',matched};
 // Несчитанный файл клиента — не «дублей нет», а «сверяли было не с чем»: личных серверов тогда
 // просто не видно, и шаг сопоставления пропускается с предупреждением.
 if(!matched)result.clientNote='Файл настроек клиента не читается ('+client.file+'): имена и адреса личных серверов неизвестны, сопоставление подключений пропущено. Проверьте настройки GigaCode и повторите сверку либо передайте сохранённый ответ клиента (--list).';
 else if(!client.readable)result.clientNote='Файл настроек клиента не читается ('+client.file+'), адреса личных серверов взяты только из ответа клиента: локальный сервер без адреса в нём не опознаётся.';
 // Без файла подтверждений не видно, ждёт ли клиент согласия на проектные секции; это не «всё
 // подтверждено», а «признак недоступен».
 if(!client.approvals.readable)result.approvalsNote='Файл подтверждений клиента не читается ('+client.approvals.file+').';
 // Неразобранный файл проекта — то же по смыслу: эталон сверки это секция поставки, и без неё
 // вердикт «нет дубля» не подтверждён, а «секции без алиаса» пусты по той же причине.
 if(!settings.readable)result.settingsNote=clientSettings.PROJECT_ERROR;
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
 return clientSettings.endpoints(inside(cwd,'.gigacode/settings.json'));
}
// Объединяем только одноимённые записи. При расхождении источников запуск не подтверждён.
function machinesOf(sections,profile,lifted){
 const machines=new Map();
 for(const server of new Set([...sections.keys(),...profile.keys(),...lifted.keys()])){
  const section=sections.get(server),personal=profile.get(server),entry=lifted.get(server);
  const point=section||personal;
  const level=section?'проектный файл':personal?'файл клиента':'поднят в сессии';
  const conflict=clientSettings.conflicts(section,personal,entry);
  const info=point||{urls:entry.url?[entry.url]:[],url:entry.url,script:entry.script};
  machines.set(server,{...info,server,level,declared:!!point&&!point.invalid,conflict,
   state:entry?.state,inSession:entry?.state==='ready'&&!conflict&&!info.invalid});
 }
 return machines;
}
function pick(entry){
 const script=relativeScript(entry.script);
 return {url:entry.url||null,urlKey:entry.urlKey||null,
  script:/^\.gigacode\/mcp\/[a-z0-9-]+\/dist\/index\.js$/i.test(script)?script:null,state:entry.state||null};
}

module.exports={survey,settingsOf,machinesOf,sameAccess,addresses};

const USAGE='Настройка: node tools/kit.js access apply --service <алиас> [--reply] [--select <сервер>] [--cli <файл интерфейса клиента>] [--list <файл вывода mcp list>]\nСверка: node tools/kit.js access [survey|plan|status] [--list <файл вывода mcp list>] [--client <файл настроек клиента>] [--process <имя> [--params <файл>]] [--json]';

// Вопрос о согласии определяется для выбранной секции с учётом текущего статуса клиента.
function stateWord(item){
 if(item.approval==='rejected')return 'отклонён';
 if(item.inSession)return 'поднят';
 if(item.approvalNeeded)return 'ожидает подтверждения';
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
 if(result.listFile)list.push('Состояние серверов приведено по сохранённому списку. Текущий запуск не проверялся.');
 if(result.settingsNote)list.push(result.settingsNote);
 if(result.clientNote)list.push(result.clientNote);
 if(result.approvalsNote)list.push(result.approvalsNote);
 if(result.note)list.push(result.note);
 return list;
}

function main(){
 const args=process.argv.slice(2),options={};
 const mode=['survey','plan','status','apply'].includes(args[0])?args.shift():'survey';
 const flags={'--list':'listFile','--client':'clientFile','--cli':'cli','--service':'service','--select':'select','--process':'plan','--plan':'plan','--params':'params'};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--json')options.json=true;
  else if(arg==='--reply'&&mode==='apply')options.reply=true;
  else if(Object.hasOwn(flags,arg)&&args[i+1]&&!args[i+1].startsWith('--')){
   const value=args[++i];options[flags[arg]]=arg==='--params'?JSON.parse(fs.readFileSync(value,'utf8')):value;
  }else{console.error(USAGE);process.exitCode=2;return;}
 }
 if(mode==='apply'){
  // Привязка поднимает список серверов живым вызовом; --cli задаёт вход интерфейса, а --list
  // перебивает живой ответ сохранённым снимком — для контура, где интерфейс поднимать нельзя.
  if(!options.service||options.clientFile||options.plan||options.params||(options.reply&&options.json)){console.error(USAGE);process.exitCode=2;return;}
  require('./access-apply').apply(process.cwd(),options,survey).then(
   result=>{
    if(result.ok===false)process.exitCode=1;
    if(options.reply&&result.summary&&result.nextAction==='finish-setup'&&result.approvalNeeded===false&&
       result.server&&result.cleanupSkipped!=='process-unknown'){
     console.log(result.summary);
    }else console.log(JSON.stringify(result,null,2));
   },
   ()=>{console.error('Не удалось проверить настройки подключения.');process.exitCode=1;}
  );
  return;
 }
 if(options.select||options.service||options.cli){console.error(USAGE);process.exitCode=2;return;}
 if(mode==='plan'&&!options.plan){console.error('Для access plan нужен --process <имя>\n'+USAGE);process.exitCode=2;return;}
 if(mode==='status'){
  const result=survey(workspaceRoot(process.cwd()),{listFile:options.listFile,clientFile:options.clientFile});
  const status={services:result.services.map(({service,server,source,binding,bindingKnown,evidence,approval,inSession,decision})=>({service,server,source,binding,bindingKnown,evidence,approval,inSession,decision})),displacedSections:result.displacedSections,extraServers:result.extraServers,literalServers:result.literalServers,unusedSections:result.unusedSections,evidence:result.evidence};
  // В статусе остального вывода сверки нет, и молчать про нечитаные файлы здесь вреднее всего:
  // пустой список дублей при непонятных настройках выглядит как порядок.
  if(result.listFile)status.listSource='saved';
  for(const key of ['settingsNote','clientNote','approvalsNote','note'])if(result[key])status[key]=result[key];
  console.log(options.json?JSON.stringify(status,null,2):[status.services.map(item=>`${item.service} → ${item.server||'—'} (${item.source})`).join('\n'),...notesOf(result)].filter(Boolean).join('\n'));
  return;
 }
 if(options.json||mode==='plan'){
  const result=survey(workspaceRoot(process.cwd()),options);
  console.log(JSON.stringify(result,null,2));
  if(result.plan&&!result.plan.ready)process.exitCode=1;
  return;
 }
 const result=survey(workspaceRoot(process.cwd()),options);
 // «разрешено» — чем алиас обеспечен сейчас (привязка либо секция поставки), и это НЕ то, что
 // пишется в mcpNames: привязывается имя кандидата из колонки «привязать». Пока mcpNames пуст,
 // в «разрешено» всегда defaultServer поставки, и перенести его в mcpNames значит не связать ничего.
 const rows=[['алиас','разрешено','источник','состояние','совпадение','привязать','решение']];
 for(const item of result.services){
  let target='—';
  if(item.decision==='автопривязка')target=item.target;
  else if(['вопрос человеку','перепривязка: подтвердить замену'].includes(item.decision))target=item.choices.join(', ');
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
 if(repin.length)console.log(`Перепривязка требует ответа человека: ${repin.map(item=>`${item.service}: сейчас ${item.binding.server} (${item.binding.level}), варианты ${item.choices.join(', ')}`).join('; ')} — в mcpNames не записывать без его ответа`);
 // Привязка на имя, которого машина не знает, не проходит молча: план прогона выдал бы вызов
 // несуществующего сервера. Когда настроек клиента не видно, имя проверить нечем и такое
 // утверждение было бы выдумкой — об этом уже говорит предупреждение о пропуске сопоставления.
 const stale=result.matched?result.services.filter(item=>item.binding&&item.bindingKnown===false):[];
 if(stale.length)console.log(`Привязки ведут на неизвестное машине имя: ${stale.map(item=>`${item.service} → ${item.binding.server} (${item.source})`).join(', ')} — проверь настройки подключений`);
 if(result.extraServers.length)console.log(`\nПоднято без алиаса: ${result.extraServers.map(item=>item.server).join(', ')}`);
 if(result.unlinkedClientServers.length)console.log(`Личных серверов в настройках клиента без связи со справочником: ${result.unlinkedClientServers.length} — имена в --json, они участвуют в сверке дублей`);
 if(result.literalServers.length)console.log(`Прямые имена серверов в записях конфига (без суффикса -alias): ${result.literalServers.join(', ')} — работают только на этой машине`);
 if(result.unusedSections.length)console.log(`Секции без алиаса: ${result.unusedSections.join(', ')} — не удалять: эти имена не связаны со справочником`);
 if(result.evidence==='config')console.log('Состояние взято из настроек: поднят ли сервер — здесь не видно; проверяют это прямой запуск сервера (mcp-check --probe) и живое чтение системы.');
 for(const line of notesOf(result))console.log(line);
}
if(require.main===module){
 try{main();}catch{
  console.error('Не удалось прочитать настройки подключения или параметры команды.');
  process.exitCode=1;
 }
}
