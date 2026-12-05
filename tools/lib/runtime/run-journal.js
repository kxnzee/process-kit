#!/usr/bin/env node
'use strict';
// Process controller: validates operations and persists transitions. Model/MCP execution stays in the harness.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {runFolderUnique,validRunFolderName,validResultName,reservedRunResultName}=require('../core/paths');
const {processModel,NAME}=require('../entities/process-model');
const {inside}=require('../core/safe-path');
const {dependencies,action,stepParams,childParams,declaredParams}=require('../entities/process-dependencies');
const {validateArtifact}=require('../contracts/artifact-contract');
const {updateHistory}=require('./history');
const storage=require('./run-storage'),trust=require('./trust'),demo=require('./demo-case');
const actScope=require('./act-scope');
const simulate=Symbol('simulate');
const computed=Symbol('computed');
const {validateDefinition,branchChoice,validateRunInput}=require('../entities/process-definition');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});storage.atomic(file,value);}
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const now=()=>new Date().toISOString();
function rows(dir){const file=inside(dir,'trace.jsonl');return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];}

function dateValue(value){if(typeof value!=='string')return null;const m=value.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);const iso=m?`${m[3]}-${m[2]}-${m[1]}`:value;if(!/^\d{4}-\d{2}-\d{2}$/.test(iso))return null;const d=new Date(iso+'T00:00:00Z');return Number.isNaN(+d)||d.toISOString().slice(0,10)!==iso?null:iso;}
function effectiveParams(cwd,spec,defaults={}){
 const params={...defaults,...spec.params,...spec.explicitParams};
 for(const key of ['startDate','endDate'])if(params[key]==='today')params[key]=spec.date;
 if(Object.keys(params).some(k=>/token|password|secret|authorization/i.test(k)))throw new Error('Секреты не являются параметрами');
 if(spec.mode==='demo'&&params.dataFile){
  const fixture=json(inside(cwd,params.dataFile)),window=fixture.result?.meta?.window;
  const match=typeof window==='string'&&window.match(/^(\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2})\s*[—–]\s*(\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2})$/);
  if(window&&!match)throw new Error('Неверный период demo-фикстуры');
  if(match){for(const [key,value]of [['startDate',match[1]],['endDate',match[2]]]){if(!dateValue(value))throw new Error('Неверная дата demo');if(Object.hasOwn({...spec.params,...spec.explicitParams},key)&&dateValue(params[key])!==dateValue(value))throw new Error('Явный период не совпадает с demo-фикстурой');params[key]=value;}if(dateValue(match[1])>dateValue(match[2]))throw new Error('Обратный период demo');}
 }
 return params;
}
function humanDate(value){const date=new Date(value);if(Number.isNaN(+date))return String(value);return date.toLocaleDateString('ru-RU',{day:'numeric',month:'long',year:'numeric'});}
// Файлы для человека вне .run/: имя артефакта → имя файла, заданное при finish.
function humanFiles(state){const result=state.result?{[state.stepResult||'result']:state.result}:{};return {...result,...(state.published||{})};}
function completionText(state){
 return state.completion?.beforeAct?'результат сохранён, запись '+state.completion.beforeAct+' не выполнялась':'готово';
}
// Факты для выбора на развилке: только счётчики из уже сохранённых артефактов, без чтения служебных файлов агентом.
function facts(artifacts){
 const result=[];
 for(const file of Object.values(artifacts)){
  if(!file.endsWith('.json'))continue;
  let data;try{data=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}
  const c=data?.counters;if(!c||typeof c!=='object')continue;
  if(Number.isInteger(c.plainCount))result.push(`историй без SDD: ${c.plainCount}`);
  if(typeof c.sddShare==='string')result.push(`доля SDD: ${c.sddShare} %`);
 }
 return result;
}
// Требование отдельного агента процесс объявляет только списком params.agentSteps, а карточка —
// единственный текст, который исполнитель читает в момент begin; без поля шаг теряется среди обычных.
function isolatedStep(state,name){
 const list=state.params?.agentSteps;
 return(Array.isArray(list)?list:typeof list==='string'?list.split(/[,\s]+/).filter(Boolean):[]).includes(name);
}
// Компактный ответ CLI: снимок целостности (identity, хеши) и дубли параметров не печатаются —
// целостность журнал сверяет по .run/state.json, а не по stdout. Полный ответ — run с --full.
function brief(command,response){
 if(!response||typeof response!=='object')return response;
 if(command==='start'){const {output,outputDir,summaryFile,startRequestFile,reused,state,connections,access,entities,readFiles,note}=response;
  return {output,outputDir,summaryFile,startRequestFile,reused,state:{status:state?.status,next_step:state?.next_step,params:state?.params},connections,access,entities,readFiles,note};}
 if(!Object.hasOwn(response,'identity'))return response;
 const {identity,artifactHashes,recordedArtifacts,scopeParams,sourceDescription,title,updated,pending,stack,...rest}=response;
 return {...rest,pending:pending?{id:pending.id,step:pending.step,index:pending.index,params:pending.params}:pending,
  stack:(stack||[]).map(frame=>({process:frame.process,call:frame.call,next:frame.next,alias:frame.alias||null})),
  note:'Полное состояние: .run/state.json этого прогона; ответ целиком — run с --full.'};
}
function summary(cwd,output,state,spec={}){
 const folder=inside(cwd,'outputs/'+output),demo=state.identity.mode==='demo',testing=state.identity.definitionTest,status=state.status==='completed'?completionText(state):state.status==='failed'?'не получилось: '+(spec.reason||state.failure?.reason||'шаг остановлен'):'выполняется',files=humanFiles(state);
 const listed=[...new Set(Object.values(files))];
 atomic(inside(folder,'итог.md'),`# ${state.title}\nДата: ${humanDate(state.identity.date||state.updated)}\nЧем закончилось: ${demo&&status==='готово'?'пробный прогон на вымышленных данных, ничего не отправлялось':demo?'пробный прогон, ничего не отправлялось; '+status:status}\nЧто сделано: ${testing?'Проверочный прогон определения. ':''}${spec.summary||state.summary||'Завершено шагов: '+state.last_step+'.'}\nОткуда данные: ${demo?'тестовые данные выбранной фикстуры':state.identity.mode==='local'?(state.sourceDescription||'локальные файлы и артефакты процесса'):'внешние источники процесса'}\nЧто отправлено и кому: ${state.identity.mode==='live'&&!state.completion?'см. подтверждённые результаты шагов':'ничего не отправлено'}\n${listed.length?'Файлы в этой папке:\n'+listed.map(name=>'- '+name).join('\n')+'\n':''}`);}
function start(cwd,spec,environment={}){
 if(spec.idempotencyKey!==undefined)return require('./start-requests').start(cwd,spec,environment,
  request=>startNew(cwd,spec,environment,request),output=>{
   operation(cwd,'recover',{output},environment);
   const dir=inside(cwd,`outputs/${output}/.run`),state=json(inside(dir,'state.json')),identity=state.identity;
   const input=path.relative(cwd,inside(dir,'inputs/input.md')),generatedInput=identity.params.input===input?input:null;
   const resolved=require('../entities/entities').manifest(cwd,identity.process,identity.params,identity.mode,identity.overrides,{generatedInput,authorizedActs:identity.authorizedActs});
   return {output,outputDir:path.dirname(dir),summaryFile:path.join(path.dirname(dir),'итог.md'),...(identity.startRequest?.requestFileHash?{startRequestFile:inside(dir,'start-request.json')}:{}),state,connections:resolved.connections,access:accessBinding(cwd,identity.mode,resolved.connections?.connections,identity.runId),entities:resolved.entities,readFiles:resolved.readFiles,files:Object.keys(identity.files),note:'Повторный start вернул существующий запуск. Продолжайте через run next; новый запуск не создан.'};
  });
 return startNew(cwd,spec,environment);
}
function startNew(cwd,spec,environment={},request={}){
 const fingerprint=environment.fingerprint||((file,body)=>hash(body));
 if(spec.definitionTest!==undefined&&typeof spec.definitionTest!=='boolean')throw new Error('definitionTest должен быть boolean');
 for(const key of ['params','explicitParams'])if(spec[key]!==undefined&&(!spec[key]||typeof spec[key]!=='object'||Array.isArray(spec[key])))throw new Error(key+': нужен объект');
 const current=new Date();spec={...spec,date:request.date??spec.date??`${current.getFullYear()}-${String(current.getMonth()+1).padStart(2,'0')}-${String(current.getDate()).padStart(2,'0')}`};
 if(spec.inputText!==undefined&&typeof spec.inputText!=='string')throw new Error('inputText должен быть текстом');
 if(!NAME.test(spec.process||'')||!['local','live','demo'].includes(spec.mode))throw new Error('Нужны process и mode');
 if(spec.definitionTest&&spec.mode==='live')throw new Error('definitionTest допускает только local/demo без внешних изменений');
 if(spec.demoCase!==undefined&&spec.mode!=='demo')throw demo.error('demo-case-invalid','demoCase доступен только в demo');
 if(spec.authorizedActs!==undefined&&(spec.mode!=='live'||!environment.agentActs))throw new Error('authorizedActs доступен только для штатного live-запуска через GigaCode');
 const draft=processModel(fs.readFileSync(inside(cwd,`processes/${spec.process}/PROCESS.md`),'utf8'));
 const params=effectiveParams(cwd,spec,declaredParams(cwd,spec.process,draft));
 const overrides=Object.fromEntries(Object.keys({...spec.params,...spec.explicitParams}).map(key=>[key,params[key]]));
 if(!spec.definitionTest)require('../entities/process-release').admitPublished(cwd,spec.process,params,overrides);
 if(spec.demoCase!==undefined)demo.read(cwd,spec.process,spec.demoCase);
 const model=validateDefinition(cwd,spec.process);if(model.data.status!=='действует')throw new Error('Процесс устарел');
 if(spec.authorizedActs!==undefined)actScope.validate(cwd,model,spec.authorizedActs);
 const slug=(spec.mode==='demo'?'проба-':'')+(spec.slug||spec.process);
 validateRunInput(cwd,spec.process,model,params,{mode:spec.mode});
 const proposed=request.output?inside(cwd,'outputs/'+request.output):runFolderUnique(cwd,`${spec.date}_${slug}`);if(!proposed)throw new Error('Неверное/занятое имя output');const output=path.basename(proposed),dir=inside(cwd,`outputs/${output}/.run`);
 const generatedInput=spec.inputText!==undefined?path.relative(cwd,inside(dir,'inputs/input.md')):null;
 if(generatedInput){params.input=generatedInput;if(Object.hasOwn(overrides,'input'))overrides.input=generatedInput;}
 const authorizedActs=environment.agentActs&&spec.mode==='live'?(spec.authorizedActs??[]):undefined;
 const dependencyOptions={generatedInput,authorizedActs};
 const resolved=require('../entities/entities').manifest(cwd,spec.process,params,spec.mode,overrides,dependencyOptions),connections=resolved.connections;
 if(connections&&!connections.ready)throw Object.assign(new Error(connections.missing.map(item=>item.reason).join('; ')),{recovery:{code:'run-connection-unavailable',process:spec.process}});
 const files=new Set([...dependencies(cwd,spec.process,params,spec.mode,spec.files||[],overrides,dependencyOptions),...(environment.files||[])]);
 if(!spec.definitionTest)require('../entities/process-release').assertPublishedTree(cwd,spec.process,params,spec.mode,overrides,[...files],dependencyOptions);
 const caseInDefinition=spec.demoCase!==undefined&&files.has(spec.demoCase)&&
  require('../entities/process-dependencies').definitionFiles(cwd,spec.process,params,overrides).includes(spec.demoCase);
 if(spec.demoCase!==undefined){
  if(params.dataFile===spec.demoCase||spec.files?.includes(spec.demoCase)||files.has(spec.demoCase)&&!caseInDefinition)throw demo.error('demo-case-invalid','Сценарий demo должен быть отдельным файлом, переданным только в demoCase');
  files.add(spec.demoCase);
 }
 // Список подключений лежит в поле connections результата разрешения: без .connections здесь
 // оказывался объект, у него нет length, и привязка молча возвращала null на любом live-прогоне.
 const runId=crypto.randomUUID(),access=accessBinding(cwd,spec.mode,connections?.connections,runId);
 const snapshots={};for(const file of files){if(!/^(processes|actions|context|adapters|config|docs|tools)\//.test(file)&&!(environment.files||[]).includes(file))throw new Error('Недопустимый файл снимка');snapshots[file]=fingerprint(file,fs.readFileSync(inside(cwd,file)));}
 if(generatedInput)snapshots[generatedInput]=hash(spec.inputText);
 const state={schemaVersion:2,revision:0,sourceDescription:spec.inputText!==undefined?'переданный текст пользователя':'локальные файлы и артефакты процесса',last_step:0,last_step_name:'',next_step:model.entry,status:'running',params,updated:now(),artifacts:{},artifactHashes:{},recordedArtifacts:{},published:{},pending:null,cursorProcess:spec.process,stack:[],scopeParams:structuredClone(params),title:String(spec.title||model.data.title||model.data.description||spec.process).replace(/[\r\n]/g,' '),identity:{runId,environmentFiles:environment.files||[],definitionTest:spec.definitionTest===true,process:spec.process,mode:spec.mode,date:spec.date,extraFiles:spec.files||[],overrides,params:structuredClone(params),hashAlgorithm:'sha256',files:snapshots}};
 if(spec.demoCase!==undefined)state.identity.demoCase=spec.demoCase;
 if(caseInDefinition)state.identity.demoCaseIsDependency=true;
 if(model.data.reportArtifact)state.identity.reportArtifact=model.data.reportArtifact;
 if(authorizedActs!==undefined){
  state.identity.authorizedActs=[...authorizedActs];
  if(authorizedActs.length)state.identity.actAccess=(access?.read||[]).filter(binding=>authorizedActs.includes(binding.route));
 }
 state.identity.sourceRevision=require('../core/paths').gitRevision(cwd);
 if(request.identity)state.identity.startRequest=request.identity;
 const events=[{ts:now(),type:'started',process:spec.process,mode:spec.mode}];
 request.reserve?.(output,spec.date,{state,events});
 fs.mkdirSync(inside(cwd,'outputs'),{recursive:true});fs.mkdirSync(path.dirname(dir));fs.mkdirSync(dir);
 if(generatedInput){fs.mkdirSync(inside(dir,'inputs'));fs.writeFileSync(inside(dir,'inputs/input.md'),spec.inputText,{flag:'wx',mode:0o600});}
 if(request.identity)fs.writeFileSync(inside(dir,'start-request.json'),request.body,{flag:'wx',mode:0o600});
 storage.stage(dir,state,events);storage.restore(dir);project(cwd,output,state);storage.finish(dir);return {output,outputDir:path.dirname(dir),summaryFile:path.join(path.dirname(dir),'итог.md'),...(request.identity?{startRequestFile:inside(dir,'start-request.json')}:{}),state,connections,access,entities:resolved.entities,readFiles:resolved.readFiles,files:Object.keys(snapshots),note:'Используйте state.params как единственные эффективные параметры. Вы — исполнитель. Продолжайте через run next/execute до finish либо зафиксированного fail; preflight не завершает задачу.'};
}
// Привязка имени к поднятому серверу — это ещё не доступ: доступ подтверждает чтение
// идентичности, записанное в .run/access.json. Controller проверяет эту запись при
// допуске act с подключением из плана.
// У OneWork отдельного чтения идентичности нет: эталон поставки (about/instraction.html) называет
// подтверждением готовности `grafinya_healthCheck`, поэтому берётся он, а не выдуманное имя.
const ACCESS_READ={jira:'get_myself',confluence:'get_current_user',bitbucket:'bitbucket_get_me',mail:'get_current_user',meta:'get_current_user',onework:'grafinya_healthCheck'};
const ADAPTER_SERVICE={'adapters/jira/ADAPTER.md':'jira','adapters/bitbucket/ADAPTER.md':'bitbucket'};
function identityRead(item){
 const system=item.service?String(item.service).split('-')[0]:ADAPTER_SERVICE[item.adapterFile];
 const operation=Object.hasOwn(ACCESS_READ,system)?ACCESS_READ[system]:null;
 return item.server&&operation?`mcp__${item.server}__${operation}`:null;
}
function accessBinding(cwd,mode,connections,runId){
 // Локальный прогон не обращается к системам, демо идёт на данных файла.
 if(!connections||!connections.length||mode!=="live")return null;
 const read=connections.map(item=>{
  const binding={service:item.mcpService,server:item.mcpServer,source:item.mcpSource,literal:!!item.mcpLiteral,route:item.route,slot:item.slot,adapterFile:item.adapterFile};
  return {...binding,call:identityRead(binding),...(runId?{requestId:actScope.accessRequest(runId,item)}:{})};
 });
 return {file:'.run/'+actScope.accessFile,runId,read,note:'Перед сетевым шагом выполните чтение идентичности. Для act сохраните подтверждение привязки текущего Run по контракту access.json. При call=null возьмите безопасную операцию чтения из адаптера выбранного сервера.'};
}
function project(cwd,output,state,spec={},recover=false){ summary(cwd,output,state,spec);
 if(['completed','failed'].includes(state.status))updateHistory(cwd,{ts:state.updated,process:state.identity.process,режим:state.identity.mode,output,итог:(state.identity.definitionTest?'Проверочный прогон определения. ':'')+(state.identity.mode==='demo'?'Пробный прогон, ничего не отправлено. ':'')+(state.status==='completed'?completionText(state):'не получилось: '+(state.failure?.reason||'шаг остановлен')),outcome:state.status==='completed'?(state.last_artifact==='mail-draft'?'draft':'success'):'failed'},{recover});
}
function saveRequest(cwd,state,output){
 if(!state.pending)return null;
 const model=processModel(fs.readFileSync(inside(cwd,`processes/${state.pending.process}/PROCESS.md`),'utf8')),step=model.steps.find(s=>s.name===state.pending.step),meta=action(cwd,step.ref);
 return {output,step:step.name,attemptId:state.pending.id,artifact:step.artifact,extension:meta.contracts[Object.keys(meta.produces)[0]]==='text'?'md':'json',next:step.next};
}
function operation(cwd,command,spec,environment={}){
 if(!validRunFolderName(spec.output))throw new Error('Неверный output');
 const release=storage.lock(inside(cwd,`outputs/${spec.output}/.run`),command==='recover');
 try{return operationLocked(cwd,command,spec,environment);}finally{release();}
}
function channel(environment,methods){
 const missing=methods.filter(method=>typeof environment[method]!=='function');
 return missing.length?{code:'act-channel-unavailable',missing}:null;
}
function readDemo(cwd,identity,fingerprint){
 const file=identity.demoCase;
 return demo.read(cwd,identity.process,file,bytes=>fingerprint(file,bytes)===identity.files[file]);
}
function canExecute(policy,context){
 return typeof policy.execute==='function'&&(policy.canExecute?.(context)??true);
}
// The caller holds the existing run lock, including during local computation.
function operationLocked(cwd,command,spec,environment={}){
 const fingerprint=environment.fingerprint||((file,body)=>hash(body));
 if(Object.hasOwn(spec,'confirmed'))throw new Error('confirmed больше не принимается: это непроверяемый флаг, используйте approval receipt');
 if(!validRunFolderName(spec.output))throw new Error('Неверный output');
 const dir=inside(cwd,`outputs/${spec.output}/.run`);
  if(command==='recover'){
   const recovered=storage.restore(dir);
   if(recovered){project(cwd,spec.output,recovered.state,recovered.spec,true);storage.finish(dir);}
  }else if(fs.existsSync(inside(dir,'transaction.json')))throw Object.assign(new Error('Незавершённая запись: используйте run recover'),{recovery:{code:'run-recover-required',output:spec.output}});
  const verified=storage.verify(dir),state=json(inside(dir,'state.json'));
  if(state.schemaVersion===2&&!verified)throw new Error('Нарушена согласованность: отсутствует checkpoint');
  if(!['running','completed','failed'].includes(state.status))throw new Error('Недопустимый статус процесса');
  if(state.identity.authorizedActs!==undefined&&!environment.agentActs)throw new Error('Запуск с authorizedActs продолжайте через штатный CLI');
  if(state.identity.startRequest?.requestFileHash&&hash(fs.readFileSync(inside(dir,'start-request.json')))!==state.identity.startRequest.requestFileHash)throw new Error('Изменён сохранённый запрос start');
  const events=[];
  function event(unused,type,data={}){const row={ts:now(),type,...data};events.push(row);return row;}
  const demoCase=state.identity.mode==='demo'&&state.identity.demoCase?readDemo(cwd,state.identity,fingerprint):null;
  for(const [file,digest]of Object.entries(state.identity.files)){
   if(demoCase&&file===state.identity.demoCase)continue;
   if(fingerprint(file,fs.readFileSync(inside(cwd,file)))!==digest)throw new Error('Изменён вход: '+file);
  }
  const dependencyModule=require('../entities/process-dependencies');
  for(const file of [...dependencyModule.runtimeFiles(cwd),...dependencyModule.definitionFiles(cwd,state.identity.process,state.identity.params,state.identity.overrides)])if(!Object.hasOwn(state.identity.files,file))throw new Error('Изменён состав зависимостей; нужен новый запуск');
  const ownInput=path.relative(cwd,inside(dir,'inputs/input.md'));
  const generatedInput=state.identity.params.input===ownInput?ownInput:null;
  const inventory=dependencies(cwd,state.identity.process,state.identity.params,state.identity.mode,state.identity.extraFiles||[],state.identity.overrides,{generatedInput,authorizedActs:state.identity.authorizedActs});
 if(state.identity.demoCase)inventory.push(state.identity.demoCase);
  const expected=Object.keys(state.identity.files).filter(file=>file!==generatedInput).sort();
  if(JSON.stringify([...new Set([...inventory,...(state.identity.environmentFiles||[])])].sort())!==JSON.stringify(expected))throw new Error('Изменён состав зависимостей; нужен новый запуск');
  state.stack ||= [];state.cursorProcess ||= state.identity.process;
  for(const [file,digest]of Object.entries(state.recordedArtifacts||{}))if(hash(fs.readFileSync(inside(dir,file)))!==digest)throw new Error('Изменён сохранённый шаг: '+file);
  if(JSON.stringify(state.params)!==JSON.stringify(state.scopeParams||state.identity.params))throw new Error('Изменены параметры');
  for(const [name,file]of Object.entries(state.artifacts))if(hash(fs.readFileSync(inside(dir,file)))!==state.artifactHashes[name])throw new Error('Изменён результат: '+name);
  if(state.status==='completed'){
   const files={...(state.result?{[state.last_artifact]:state.result}:{}),...(state.published||{})};
   for(const [artifact,name]of Object.entries(files))if(!fs.readFileSync(inside(cwd,`outputs/${spec.output}/${name}`)).equals(fs.readFileSync(inside(dir,state.artifacts[artifact]))))throw new Error('Изменён опубликованный результат: '+name);
  }
  const model=validateDefinition(cwd,state.cursorProcess);
  const checkingDemo=state.identity.mode==='demo'&&state.identity.definitionTest;
  function isAuthorizedAct(path){return environment.agentActs&&state.identity.authorizedActs?.includes(path);}
  function lastArtifact(){
   return state.last_artifact||state.stack.slice().reverse().find(frame=>frame.last_artifact)?.last_artifact;
  }
  function reportBeforeAct(step){
   if(state.status!=='running'||state.identity.mode!=='live'||!environment.agentActs||
      state.identity.authorizedActs?.length!==0||state.pending||step?.kind!=='action'||action(cwd,step.ref).kind!=='act')return;
   const artifact=state.identity.reportArtifact,rootScope=state.stack[0]??state;
   if(artifact&&Object.hasOwn(rootScope.artifacts,artifact)){
    return {artifact,file:rootScope.artifacts[artifact],hash:rootScope.artifactHashes[artifact]};
   }
  }
  function demoAttempt(step){
   if(state.pending?.simulation)return state.pending.simulation;
   const route=actScope.route(state.stack,step.name);
   const index=rows(dir).filter(event=>event.type==='step_started'&&event.index===state.last_step+1&&event.simulation?.route===route).length;
   return {route,index};
  }
  function demoReply(attempt){return demoCase?.effects[attempt.route]?.[attempt.index];}
  function verifyEffect(outcome){
   if(state.identity.mode==='live'){
    const request=effectRequest();
    if(state.pending.approval?.verification==='run-scope-recorded'){
     if(!isAuthorizedAct(actScope.route(state.stack,state.pending.step)))throw new Error('Действие отсутствует в области запуска');
     return actScope.observation(request,spec.effect,outcome);
    }
    return trust.verify(environment,'effect',request,spec.effect,outcome);
   }
   const attempt=state.pending.simulation;
   if(!spec[simulate]||!attempt||demoReply(attempt)?.outcome!==outcome)throw demo.error('demo-effect-unavailable','Исход demo определяет контроллер по сценарию');
   return {verification:'simulated',outcome};
  }
  function verifyNotApplied(){
   const effect=verifyEffect('not-applied');
   const prefix=String(state.pending.index).padStart(2,'0')+'-'+state.pending.step+'.';
   if(fs.readdirSync(dir).some(file=>file.startsWith(prefix)))throw Object.assign(
    new Error('Есть результат незавершённого save: сверьте текущую попытку и восстановите её сохранение'),
    {recovery:{code:'act-save-incomplete',attemptId:state.pending.id}});
   return effect;
  }
  function decision(step){return branchChoice(cwd,state.cursorProcess,model,step,state.params,Object.fromEntries(Object.entries(state.artifacts).map(([name,file])=>[name,file.endsWith('.json')?json(inside(dir,file)):fs.readFileSync(inside(dir,file),'utf8')])));}
  function approvalFor(branch,target){return trust.request(state,spec.output,'user-decision',{step:branch.name,target,params:state.params});}
  function needsApproval(target){return target!=='end'||state.stack.length>0;}
  function prepareAction(step,meta){
   const params=stepParams(state.params,step,state.identity.overrides,Object.fromEntries(Object.entries(state.artifacts).map(([name,file])=>[name,path.relative(cwd,inside(dir,file))])),meta.defaults);
   const inputs=Object.fromEntries(meta.consumes.artifacts.map(name=>[name,state.artifacts[name]?.endsWith('.json')?json(inside(dir,state.artifacts[name])):fs.readFileSync(inside(dir,state.artifacts[name]),'utf8')]));
   const context={cwd,processName:state.cursorProcess,actionName:step.ref,meta,params,inputs,mode:state.identity.mode};
   const prepared=require('../actions/action-runtime').runtime(cwd,step.ref,meta).prepare?.(context);if(prepared)Object.assign(params,prepared);
   return params;
  }
  function actionRequest(step,params){
   const meta=action(cwd,step.ref),config=require('../config/config'),connections=[];
   for(const slot of ['taskStore','codeStore'].filter(slot=>meta.consumes.params.includes(slot))){
    const declared=config.querySpec(cwd,state.cursorProcess,params);
    const selected=config.resolveStore(cwd,config.loadConfig(cwd,model.data.requires.config||[]),slot,params[slot],config.requiredFields(cwd,state.cursorProcess,params),params[slot+'McpServer'],declared.roles.length>0);
    connections.push({slot,id:selected.id,adapterFile:selected.adapterFile,mcpService:selected.mcpService,mcpServer:selected.mcpServer,mcpSource:selected.mcpSource,mcpLiteral:selected.mcpLiteral,settings:selected.settings});
   }
   return trust.request(state,spec.output,'external-action',{step:step.name,action:step.ref,adapter:{declaration:meta.adapter,connections},params});
  }
  function effectRequest(){return trust.request(state,spec.output,'external-effect',{step:state.pending.step,action:model.steps.find(s=>s.name===state.pending.step).ref,attemptId:state.pending.id,approvalRequestId:state.pending.approval?.requestId||null,params:state.pending.params});}
  const stepStatus=state.status==='failed'?'failed':state.status==='completed'?'completed':state.pending?(action(cwd,model.steps.find(s=>s.name===state.pending.step).ref).kind==='act'?'blocked':'running'):'pending';
  const responsePaths={stepStatus,mode:state.identity.mode,outputDir:path.dirname(dir),summaryFile:path.join(path.dirname(dir),'итог.md'),resultFile:state.result?path.join(path.dirname(dir),state.result):null,...(state.identity.startRequest?.requestFileHash?{startRequestFile:inside(dir,'start-request.json')}:{} )};
  if(command==='next'||command==='recover'){
   if(command==='recover')project(cwd,spec.output,state,{},true);
   if(state.status!=='running')return {...responsePaths,status:state.status,operation:'done',output:spec.output,result:state.result||null,failure:state.failure||null,...(state.completion?{completion:state.completion}:{})};
   if(state.next_step==='end')return {...responsePaths,status:state.status,operation:state.stack.length?'leave':'finish',spec:{output:spec.output,...(!state.stack.length&&model.data.resultName?{resultName:model.data.resultName}:{})},lastArtifact:state.last_artifact};
   const step=model.steps.find(item=>item.name===state.next_step);
   if(!step)throw new Error('Текущий шаг отсутствует в процессе');
   if(step.kind==='branch'){
    const resolved=decision(step);
    const userInstruction=checkingDemo?'Для user передайте тестовый выбор с пояснением из условий проверочного сценария.':'Для user запишите явный ответ человека из диалога, при молчании выберите безопасную остановку.';
    return {...responsePaths,status:state.status,operation:'choose',spec:{output:spec.output,step:step.name,...(resolved?{target:resolved.target}:{})},targets:resolved?[resolved.target]:step.targets,decision:resolved?.reason,decisionMode:resolved?'code':step.decision||'model',requiresApproval:false,verificationAvailable:typeof environment.verifyApproval==='function',approvalRequests:step.decision==='user'&&state.identity.runId?step.targets.filter(needsApproval).map(target=>approvalFor(step,target)):[],step:step.name,branch:step.body.join('\n').trim(),facts:facts(Object.fromEntries(Object.entries(state.artifacts).map(([name,file])=>[name,inside(dir,file)]))),instruction:'Вызовите run choose с данным spec и target. Для model/user нужен непустой decision. '+userInstruction+' Receipt доверенного хоста необязателен. После выбора снова вызовите next.'};
   }
   if(step.kind==='process')return {...responsePaths,status:state.status,operation:'enter',spec:{output:spec.output,step:step.name},process:step.ref};
   const meta=action(cwd,step.ref),params=state.pending?.params||stepParams(state.params,step,state.identity.overrides,Object.fromEntries(Object.entries(state.artifacts).map(([name,file])=>[name,path.relative(cwd,inside(dir,file))])),meta.defaults),context={cwd,processName:state.cursorProcess,actionName:step.ref,meta,params,mode:state.identity.mode};
   if(meta.kind==='act'){
    const route=actScope.route(state.stack,step.name);
    const target={output:spec.output,step:step.name,...(state.pending?{attemptId:state.pending.id}:{})};
    const artifact=lastArtifact();
    const partialResult=artifact?inside(dir,state.artifacts[artifact]):null;
    const card={...responsePaths,status:state.status,action:step.ref,kind:'act',route,spec:target,partialResult};
    if(state.identity.mode!=='live'){
     const attempt=demoAttempt(step),reply=demoReply(attempt);
     const unknown=state.pending?.simulation&&reply?.outcome==='unknown';
     if(reply&&(!state.pending||state.pending.simulation)&&!unknown)return {...card,stepStatus:state.pending?'running':'pending',operation:'execute',simulated:true,instruction:'Вызовите run execute. Контроллер имитирует действие по сценарию demo.'};
     return {...card,stepStatus:'blocked',operation:'blocked',verificationAvailable:false,recovery:{code:unknown?'demo-effect-unknown':'demo-effect-unavailable',route:attempt.route},instruction:unknown?'Сценарий оставил исход неизвестным. Попытка сохранена; повтор запрещён.':'Для проверки этого шага используйте demo со сценарием и ответом для текущего пути. Внешний вызов недоступен.'};
    }
    if(state.pending){
     if(state.pending.approval?.verification==='run-scope-recorded'&&isAuthorizedAct(route)){
      return {...card,operation:'reconcile',params:state.pending.params,readFiles:[`actions/${step.ref}/ACTION.md`],
       save:saveRequest(cwd,state,spec.output),effectRequest:effectRequest(),attemptId:state.pending.id,effectSource:'agent-observed',
       instruction:'Сверьте исход текущей попытки чтением в той же системе. Applied разрешает save, подтверждённый not-applied — retry, unknown сохраняет попытку без повтора.'};
     }
     const recovery=channel(environment,['verifyEffect']);
     return {...card,operation:'reconcile',params:state.pending.params,readFiles:[`actions/${step.ref}/ACTION.md`],save:saveRequest(cwd,state,spec.output),effectRequest:effectRequest(),verificationAvailable:!recovery,...(recovery?{recovery}:{}),attemptId:state.pending.id,instruction:'Сверьте исход текущей попытки. Applied разрешает save, not-applied — retry, unknown сохраняет попытку. Внешний вызов не повторяйте.'};
    }
    if(environment.agentActs){
     if(!isAuthorizedAct(route)){
      const report=reportBeforeAct(step);
      if(report)return {...card,operation:'finish',spec:{output:spec.output,beforeAct:route},lastArtifact:report.artifact,partialResult:inside(dir,report.file),recovery:actScope.blocked(route),
       instruction:'Сохраните объявленный отчёт через finish со spec карточки и именем файла. Запись пропущена.'};
      return {...card,stepStatus:'blocked',operation:'blocked',recovery:actScope.blocked(route),instruction:'Запись не входит в исходное поручение этого прогона. Используйте уже сохранённые результаты.'};
     }
     const prepared=prepareAction(step,meta),request=actionRequest(step,prepared);
     const recovery=actScope.checkAccess(dir,state.identity,route,request.adapter.connections);
     if(recovery)return {...card,stepStatus:'blocked',operation:'blocked',recovery,instruction:recovery.message};
     return {...card,operation:'begin',params:prepared,readFiles:[`actions/${step.ref}/ACTION.md`],
      instruction:'Действие входит в исходное поручение. Вызовите begin, выполните один вызов по pending.params и перейдите к сверке через next.'};
    }
    const recovery=channel(environment,['verifyApproval','verifyEffect']),prepared=prepareAction(step,meta);
    return {...card,stepStatus:'blocked',operation:'approval-required',params:prepared,approvalRequest:actionRequest(step,prepared),verificationAvailable:!recovery,...(recovery?{recovery}:{}),instruction:'До begin нужны проверенный approval и канал сверки исхода. При недоступности канала восстановите подключённую доверенную интеграцию.'};
   }
   const policy=require('../actions/action-runtime').runtime(cwd,step.ref,meta),automatic=canExecute(policy,context),isolated=!automatic&&isolatedStep(state,step.name);
   const demoInstruction=state.identity.mode==='demo'?'Используйте только выбранные вымышленные данные. Внешние инструменты не вызывайте. ':'';
   return {...responsePaths,...(isolated?{delegation:'agent'}:{}),status:state.status,operation:automatic?'execute':state.pending?'model':'begin',spec:{output:spec.output,step:step.name,...(state.pending?{attemptId:state.pending.id}:{})},action:step.ref,readFiles:[`actions/${step.ref}/ACTION.md`],params,save:{output:spec.output,step:step.name,...(state.pending?{attemptId:state.pending.id}:{}),artifact:step.artifact,extension:meta.contracts[Object.keys(meta.produces)[0]]==='text'?'md':'json',next:step.next},instruction:automatic?'Вызовите run execute с данным spec: штатная локальная функция рассчитает и сохранит результат.':demoInstruction+(isolated?'Шаг объявлен в agentSteps: передайте выполнение отдельному агенту клиента с этой карточкой. Он сам сохраняет артефакт через run save и возвращает сводку до пяти строк. Отдельный контекст недоступен — выполните шаг сами. ':'')+'Вы исполняете рецепт ACTION.md. После begin подготовьте фактический content и вызовите save. При невозможности продолжить — fail с причиной, а не итог об успехе.'};
  }
  function chooseBranch(branch,target){
   if(branch?.kind!=='branch'||!branch.targets.includes(target))throw new Error('Шаг не соответствует сохранённой позиции или цель не объявлена');
   const approval=branch.decision==='user'&&spec.approval!==undefined?trust.verify(environment,'approval',approvalFor(branch,target),spec.approval,'approved'):null;
   const resolved=decision(branch);
   if(resolved?resolved.target!==target:typeof spec.decision!=='string'||!spec.decision.trim())throw new Error('Выбор ветки не соответствует условию или нет decision');
   const userApproval=approval||(checkingDemo?{verification:'simulated'}:needsApproval(target)?{verification:'conversation-recorded'}:{verification:'not-requested',reason:'terminal-exit'});
   event(dir,'branch_decision',{process:state.cursorProcess,step:branch.name,next:target,reason:resolved?.reason||spec.decision,decisionMode:resolved?'code':branch.decision||'model',...(branch.decision==='user'?{approval:userApproval}:{})});
   return target;
  }
  function selected(kind){
   if(state.status!=='running'||state.pending)throw new Error('Сначала завершите сохранение текущего шага');
   if(spec.process&&spec.process!==state.cursorProcess)throw new Error('Используйте enter для вызова подпроцесса');
   const step=model.steps.find(s=>s.name===spec.step);if(!step||step.kind!==kind)throw new Error('Неверный тип текущего шага');
   if(spec.step!==state.next_step)throw new Error('Шаг не соответствует сохранённой позиции: сначала отдельный run choose');
   if(spec.action&&spec.action!==step.ref)throw new Error('Действие не соответствует текущему шагу');
   return step;
  }
  function requireEnd(){if(state.next_step!=='end')throw new Error('Маршрут не завершён: сначала отдельный run choose');}
  if(state.status==='completed'&&!['finish','publish'].includes(command))throw new Error('Завершённый прогон нельзя изменить');
  if(state.status==='failed')throw new Error('Неудачный прогон нельзя продолжить: нужен новый запуск');
  if(command==='choose'){
   if(state.status!=='running'||state.pending||spec.step!==state.next_step)throw new Error('Choose требует текущую развилку без pending');
   state.next_step=chooseBranch(model.steps.find(s=>s.name===state.next_step),spec.target);
  }else if(command==='enter'){
   const step=selected('process');if(state.stack.length+1>=require('../config/config').loadMaster(cwd).execution.maxProcessDepth)throw new Error('Глубина подпроцессов превышена');
   const params=childParams(cwd,model,step,state.params,Object.fromEntries(Object.entries(state.artifacts).map(([k,f])=>[k,path.relative(cwd,inside(dir,f))])),state.identity.overrides);
   const childFile=`processes/${step.ref}/PROCESS.md`;if(!Object.hasOwn(state.identity.files,childFile))throw new Error('Подпроцесс отсутствует в снимке');
   const child=processModel(fs.readFileSync(inside(cwd,childFile),'utf8'));validateRunInput(cwd,step.ref,child,params);
   state.stack.push({process:state.cursorProcess,call:step.name,next:step.next,alias:step.artifact||null,params:state.params,artifacts:structuredClone(state.artifacts),artifactHashes:structuredClone(state.artifactHashes),last_artifact:state.last_artifact||null});
   state.cursorProcess=step.ref;state.params=params;state.scopeParams=structuredClone(params);state.next_step=child.entry;state.last_artifact=null;
   event(dir,'process_entered',{process:step.ref,step:step.name,depth:state.stack.length});
  }else if(command==='leave'){
   if(state.status!=='running'||state.pending||!state.stack.length)throw new Error('Нет завершённого вызова подпроцесса');requireEnd();
   if(!state.last_artifact)throw new Error('Подпроцесс не создал результат');
   const port=state.last_artifact,file=state.artifacts[port],digest=state.artifactHashes[port],child=state.cursorProcess,frame=state.stack.pop(),alias=frame.alias||port;
   state.cursorProcess=frame.process;state.params=frame.params;state.scopeParams=structuredClone(frame.params);state.artifacts=frame.artifacts;state.artifactHashes=frame.artifactHashes;state.artifacts[alias]=file;state.artifactHashes[alias]=digest;state.last_artifact=alias;state.last_step_name=frame.call;state.next_step=frame.next;
   event(dir,'process_left',{process:child,parent:frame.process,step:frame.call,next:frame.next,artifact:alias});
  }else if(command==='begin'){
   const step=selected('action'),meta=action(cwd,step.ref);
   for(const input of meta.consumes.artifacts||[])if(!Object.hasOwn(state.artifacts,input))throw new Error('Нет входного артефакта '+input);
   if(state.status==='completed')throw new Error('Завершённый прогон нельзя продолжить: нужен новый запуск');
   const simulating=meta.kind==='act'&&state.identity.mode!=='live';
   const simulation=simulating?demoAttempt(step):null;
   const reply=simulation?demoReply(simulation):null;
   if(simulating&&(!spec[simulate]||!reply))throw demo.error('demo-effect-unavailable','Внешнее изменение допустимо только в live; для симуляции используйте run execute со сценарием demo');
   const route=actScope.route(state.stack,step.name);
   const agentAct=meta.kind==='act'&&!simulating&&environment.agentActs;
   if(agentAct&&!isAuthorizedAct(route))throw Object.assign(new Error('Запись не входит в исходное поручение этого прогона'),{recovery:actScope.blocked(route)});
   const unavailable=meta.kind==='act'&&!simulating&&!agentAct?channel(environment,['verifyApproval','verifyEffect']):null;
   if(unavailable)throw Object.assign(new Error('Нет доверенного канала '+unavailable.missing.join(', ')+'; операция заблокирована'),{recovery:unavailable});
   const params=prepareAction(step,meta);
   if(reply?.params&&!demo.matches(reply.params,params))throw demo.error('demo-params-mismatch','Подготовленные параметры действия не совпадают с ожидаемыми',{route:simulation.route});
   let approval=null;
   if(meta.kind==='act'&&!simulation){
    const request=actionRequest(step,params);
    if(agentAct){
     const recovery=actScope.checkAccess(dir,state.identity,route,request.adapter.connections);
     if(recovery)throw Object.assign(new Error(recovery.message),{recovery});
    }
    approval=agentAct?{verification:'run-scope-recorded',requestId:request.id}:trust.verify(environment,'approval',request,spec.approval,'approved');
   }
   state.next_step=step.name;state.pending={id:crypto.randomUUID(),step:spec.step,process:state.cursorProcess,index:state.last_step+1,params,...(approval?{approval}:{}),...(simulation?{simulation}:{})};
   event(dir,'step_started',{id:state.pending.id,step:spec.step,process:state.cursorProcess,index:state.pending.index,...(simulation?{simulation}:{})});
  }else if(command==='retry'){
   if(state.status!=='running'||!state.pending||spec.attemptId!==state.pending.id)throw new Error('Retry требует текущий attemptId');
   if(action(cwd,model.steps.find(s=>s.name===state.pending.step).ref).kind!=='act')throw new Error('Retry предназначен только для внешнего действия');
   const effect=verifyNotApplied();
   event(dir,'step_retry_authorized',{id:state.pending.id,step:state.pending.step,effect});state.pending=null;
  }else if(command==='save'){
   if(state.status!=='running'||!state.pending||state.pending.step!==spec.step)throw new Error('Сначала begin этого шага');
   if(state.schemaVersion===2&&spec.attemptId!==state.pending.id)throw new Error('Неверный attemptId: получите текущую попытку через run next');
   if(!NAME.test(spec.artifact||'')||!['json','md','txt'].includes(spec.extension))throw new Error('Нужны artifact и extension');
   const model=processModel(fs.readFileSync(inside(cwd,`processes/${state.pending.process}/PROCESS.md`),'utf8')),step=model.steps.find(s=>s.name===spec.step);
   if(spec.action&&spec.action!==step.ref)throw new Error('Действие не соответствует текущему шагу');
   if(step.artifact!==spec.artifact)throw new Error('Артефакт не соответствует шагу');
   let value=spec[simulate]?demoReply(state.pending.simulation).content:spec.content;
   if(spec.extension==='json')value=typeof value==='string'?JSON.parse(value):structuredClone(value);
   const meta=action(cwd,step.ref),inputs=Object.fromEntries(meta.consumes.artifacts.map(name=>[name,state.artifacts[name].endsWith('.json')?json(inside(dir,state.artifacts[name])):fs.readFileSync(inside(dir,state.artifacts[name]),'utf8')]));
   const context={cwd,processName:state.cursorProcess,actionName:step.ref,meta,params:state.pending.params,inputs,mode:state.identity.mode};
   const effect=meta.kind==='act'?verifyEffect('applied'):null;
   const policy=require('../actions/action-runtime').runtime(cwd,step.ref,meta);
   if(demoCase&&meta.kind!=='act'&&!spec[computed]&&canExecute(policy,context)){
    const code=meta.kind==='source'?'demo-source-execute-required':'demo-step-execute-required';
    throw demo.error(code,'Вычисляемый шаг в этом сценарии сохраняется через run execute');
   }
   if(policy.normalize)value=policy.normalize({...context,value});
   const port=Object.keys(meta.produces)[0];
   validateArtifact(cwd,step.ref,port,spec.extension,value,context);
   const content=typeof value==='string'?value:JSON.stringify(value,null,2)+'\n';if(typeof content!=='string')throw new Error('Нет content');
   if(spec.extension==='json'){const data=JSON.parse(content);if(data.meta?.window&&state.params.startDate&&state.params.endDate){const match=data.meta.window.match(/^(.*?)\s*[—–]\s*(.*?)$/);if(!match||dateValue(match[1])!==dateValue(state.params.startDate)||dateValue(match[2])!==dateValue(state.params.endDate))throw new Error('Период артефакта не совпадает с состоянием');}}
   if(spec.next!==step.next)throw new Error('Следующий узел не соответствует процессу');
   if(spec.next!=='end'&&!model.steps.some(s=>s.name===spec.next))throw new Error('Неверный следующий узел');
   const file=String(state.pending.index).padStart(2,'0')+'-'+spec.step+'.'+spec.extension,full=inside(dir,file);
   if(fs.existsSync(full)){if(hash(fs.readFileSync(full))!==hash(content))throw new Error('Незавершённая фиксация содержит другой результат');}else fs.writeFileSync(full,content,{flag:'wx',mode:0o600});
   if(!rows(dir).some(e=>e.type==='step_completed'&&e.id===state.pending.id))event(dir,'step_completed',{id:state.pending.id,step:state.pending.step,process:state.pending.process,index:state.pending.index,...(state.pending.approval?{approval:state.pending.approval}:{}),...(effect?{effect}:{}),artifact:spec.artifact,file,hash:hash(content)});
   state.recordedArtifacts ||= {};state.recordedArtifacts[file]=hash(content);state.artifacts[spec.artifact]=file;state.artifactHashes[spec.artifact]=hash(content);state.last_step=state.pending.index;state.last_step_name=spec.step;state.last_artifact=spec.artifact;state.next_step=spec.next;state.pending=null;
  }else if(command==='finish'||command==='fail'){
   if(command==='finish'){
    if(state.status==='completed'&&spec.resultName!==state.result)throw new Error('Завершённый результат нельзя переименовать');
    if(!['running','completed'].includes(state.status)||state.pending||!state.last_step)throw new Error('Шаг не завершён или прогон остановлен');
    if(spec.beforeAct!==undefined){
     if(state.status==='completed'){
      if(spec.beforeAct!==state.completion?.beforeAct)throw new Error('Завершённый маршрут нельзя изменить');
     }else{
      const step=model.steps.find(item=>item.name===state.next_step);
      const report=reportBeforeAct(step);
      if(!report||spec.beforeAct!==actScope.route(state.stack,step.name))throw new Error('Завершение перед записью требует сохранённый отчёт reportArtifact и текущий шаг вне поручения');
      state.artifacts[report.artifact]=report.file;
      state.artifactHashes[report.artifact]=report.hash;
      state.last_artifact=report.artifact;
      state.completion={beforeAct:spec.beforeAct,artifact:report.artifact};
     }
    }else if(!state.completion){
     if(state.stack.length||state.cursorProcess!==state.identity.process)throw new Error('Сначала leave: родительский процесс ещё не завершён');
     requireEnd();
     if(model.data.resultName!==undefined&&spec.resultName!==model.data.resultName)throw new Error('Имя результата по определению: '+model.data.resultName);
    }
    const expectedEffects=Object.keys(demoCase?.effects||{});
    if(expectedEffects.length){
     const trace=rows(dir);
     const applied=new Set(trace.filter(row=>row.type==='step_completed'&&row.effect?.verification==='simulated').map(row=>row.id));
     const routes=new Set(trace.filter(row=>row.type==='step_started'&&applied.has(row.id)).map(row=>row.simulation?.route));
     const unused=expectedEffects.find(route=>!routes.has(route));
     if(unused)throw demo.error('demo-effect-unexercised','Маршрут demo не прошёл ожидаемое действие',{route:unused});
    }
    for(const [name,wanted] of Object.entries(demoCase?.expect||{})){
     const artifact=Object.hasOwn(state.artifacts,name)?state.artifacts[name]:null;
     if(!artifact||!demo.matches(wanted,artifact.endsWith('.json')?json(inside(dir,artifact)):fs.readFileSync(inside(dir,artifact),'utf8')))throw demo.error('demo-result-mismatch','Результат demo не совпал с ожиданием',{artifact:name});
    }
    if(reservedRunResultName(spec.resultName))throw new Error('Зарезервированное имя результата');
    if(!validResultName(spec.resultName))throw new Error('Нужно имя файла для человека');
    const last=state.artifacts[state.last_artifact],bytes=fs.readFileSync(inside(dir,last)),human=inside(cwd,`outputs/${spec.output}/${spec.resultName}`);
    if(fs.existsSync(human)&&!fs.readFileSync(human).equals(bytes))throw new Error('Другой результат уже существует');if(!fs.existsSync(human))fs.writeFileSync(human,bytes,{flag:'wx',mode:0o600});state.result=spec.resultName;state.stepResult='result:'+state.last_artifact;state.next_step='end';state.status='completed';
   }else{
    if(state.pending&&action(cwd,model.steps.find(s=>s.name===state.pending.step).ref).kind==='act'){
     const effect=verifyNotApplied();
     event(dir,'step_not_applied',{id:state.pending.id,step:state.pending.step,effect});state.pending=null;
    }
    if(state.status==='completed')throw new Error('Завершённый прогон нельзя объявить неудачным');
    state.status='failed';state.failure={reason:spec.reason||state.failure?.reason||'шаг остановлен'};
   }
   if(!rows(dir).some(e=>e.type==='finished'&&e.status===state.status))event(dir,'finished',{status:state.status,...(state.completion?{completion:state.completion}:{})});
  }else if(command==='publish'){
   if(state.status!=='completed')throw new Error('Публиковать файлы можно только в завершённом прогоне');
   if(!Object.hasOwn(state.artifacts,spec.artifact))throw new Error('Нет сохранённого артефакта '+spec.artifact);
   if(!validResultName(spec.name)||reservedRunResultName(spec.name))throw new Error('Нужно незанятое имя файла для человека');
   const bytes=fs.readFileSync(inside(dir,state.artifacts[spec.artifact])),human=inside(cwd,`outputs/${spec.output}/${spec.name}`);
   if(fs.existsSync(human)&&!fs.readFileSync(human).equals(bytes))throw new Error('Другой файл уже существует');
   if(!fs.existsSync(human))fs.writeFileSync(human,bytes,{flag:'wx',mode:0o600});
   state.published={...(state.published||{}),[spec.artifact]:spec.name};
  }else throw new Error('Неизвестная операция');
  state.updated=now();if(spec.summary)state.summary=spec.summary;
  storage.stage(dir,state,events,spec);storage.restore(dir);project(cwd,spec.output,state,spec);storage.finish(dir);
 return {...state,save:state.pending?.simulation?null:saveRequest(cwd,state,spec.output),summaryFile:path.join(path.dirname(dir),'итог.md'),outputDir:path.dirname(dir),resultFile:state.result?path.join(path.dirname(dir),state.result):null};
}
// Отказ шага при известной позиции завершает прогон: иначе он остаётся «выполняется» без записи в истории.
// Неизвестный output, чужой путь или нарушенная целостность отказом шага не считаются.
function failStep(cwd,output,reason,environment={},perform=operation){
 let dir;
 try{dir=inside(cwd,`outputs/${output}/.run`);const state=json(inside(dir,'state.json'));if(state.status!=='running')return;perform(cwd,'fail',{output,reason},environment);}
 catch(error){
  const integrity=['Нарушена согласованность','Незавершённая запись','Журнал занят','Изменён вход: ','Изменён сохранённый шаг: ','Изменены параметры','Изменён результат: ','Изменён состав зависимостей'];
  if(!dir||integrity.some(part=>error.message.startsWith(part)))throw error;
 }
}
function execute(cwd,spec,environment={}){
 if(!validRunFolderName(spec.output))throw new Error('Неверный output');
 const release=storage.lock(inside(cwd,`outputs/${spec.output}/.run`));
 try{return executeLocked(cwd,spec,environment);}finally{release();}
}
function executeLocked(cwd,spec,environment){
 const operation=operationLocked;
 const dir=inside(cwd,`outputs/${spec.output}/.run`),card=operation(cwd,'next',{output:spec.output},environment);
 if(card.operation==='choose')throw new Error('Сначала отдельный run choose, затем next и execute');
 if(card.operation==='done')throw new Error('Прогон завершён: новый шаг не выполняется, нужен новый запуск');
 else if(spec.step!==card.spec?.step)throw new Error('Текущий шаг карточки — '+card.spec?.step+': передайте его spec без изменений');
 else if(card.operation!=='execute'){
  if(card.recovery)throw Object.assign(new Error(card.instruction),{recovery:card.recovery,summaryFile:card.summaryFile});
  const instruction=card.operation==='reconcile'?'Сначала сверьте исход текущей попытки; повтор действия запрещён.':card.kind==='act'?card.instruction:card.operation==='begin'?'Вызовите run begin с spec карточки next, выполните ACTION.md и сохраните результат через run save.':card.operation==='model'?'Шаг уже начат: выполните ACTION.md и сохраните результат через run save.':'Вызовите run next для допустимой операции.';
  throw Object.assign(new Error('Этот шаг не имеет штатного локального вычисления. '+instruction),{summaryFile:card.summaryFile});
 }
 if(card.simulated){
  const internal={[simulate]:true,output:spec.output,step:spec.step};
  if(spec.attemptId&&spec.attemptId!==card.spec.attemptId)throw new Error('Неверный attemptId: получите текущую попытку через run next');
  if(!card.spec.attemptId)operation(cwd,'begin',internal,environment);
  const state=json(inside(dir,'state.json')),attempt=state.pending.simulation;
  const reply=readDemo(cwd,state.identity,environment.fingerprint||((file,body)=>hash(body))).effects[attempt.route][attempt.index];
  if(reply.outcome==='unknown')return operation(cwd,'next',{output:spec.output},environment);
  if(reply.outcome==='not-applied')return operation(cwd,'retry',{...internal,attemptId:state.pending.id},environment);
  return operation(cwd,'save',{...saveRequest(cwd,state,spec.output),[simulate]:true},environment);
 }
 let attemptId;
 try{
  let state=json(inside(dir,'state.json'));
  if(spec.attemptId&&spec.attemptId!==state.pending?.id)throw new Error('Неверный attemptId: получите текущую попытку через run next');
  if(state.status!=='running')throw new Error('Прогон уже завершён: '+state.status);
  if(!state.pending&&state.next_step!==spec.step)throw new Error('Текущий шаг карточки — '+state.next_step+': передайте его spec без изменений');
  if(!state.pending)operation(cwd,'begin',spec,environment);
  state=json(inside(dir,'state.json'));
  attemptId=state.pending.id;
  const model=processModel(fs.readFileSync(inside(cwd,`processes/${state.cursorProcess}/PROCESS.md`),'utf8')),step=model.steps.find(item=>item.name===state.pending.step),meta=action(cwd,step.ref),inputs=Object.fromEntries(meta.consumes.artifacts.map(name=>[name,state.artifacts[name].endsWith('.json')?json(inside(dir,state.artifacts[name])):fs.readFileSync(inside(dir,state.artifacts[name]),'utf8')]));
  const context={cwd,processName:state.cursorProcess,actionName:step.ref,meta,params:state.pending.params,inputs,mode:state.identity.mode},policy=require('../actions/action-runtime').runtime(cwd,step.ref,meta);
  if(meta.kind==='act'||!canExecute(policy,context))throw new Error('Этот шаг не имеет штатного локального вычисления: используйте next и ACTION.md');
  const value=policy.execute(context),extension=meta.contracts[Object.keys(meta.produces)[0]]==='text'?'md':'json';
  return operation(cwd,'save',{output:spec.output,step:step.name,attemptId:state.pending.id,artifact:step.artifact,extension,content:value,next:step.next,[computed]:true},environment);
 }catch(error){
  let pending=null;
  if(attemptId){try{pending=json(inside(dir,'state.json')).pending;}catch{/* Состояние недоступно: сбой шага не фиксируем, исходную ошибку не затираем. */}}
  if(attemptId&&pending?.id===attemptId)failStep(cwd,spec.output,error.message,environment,operationLocked);
  error.summaryFile=path.join(path.dirname(dir),'итог.md');throw error;
 }
}
module.exports={brief,start,operation,execute,failStep,effectiveParams,accessBinding};
