'use strict';
const fs=require('node:fs');
const {inside}=require('../core/safe-path');
const {validateValue}=require('../contracts/value-contract');
const FILES={master:'config/master/config.json',team:'config/team/config.json',my:'config/my/config.json'};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const DEFAULTS=new Set(['taskStore','codeStore','project','repository']);
function loadMaster(cwd){
 const master=JSON.parse(fs.readFileSync(inside(cwd,FILES.master),'utf8'));
 validateValue(require('./config-contract').master,master);
 // Суффикс -alias обязателен в самом справочнике: ключ без него не читается как алиас ни в
 // одной записи, то есть такое объявление было бы недостижимым.
 for(const alias of Object.keys(master.mcpServersAlias||{}))if(!alias.endsWith(ALIAS_SUFFIX))throw new Error(`${FILES.master}: ключ mcpServersAlias «${alias}» должен заканчиваться на ${ALIAS_SUFFIX}`);
 return master;
}
function hasLocalUrl(my){
 return my?.storage?.mode==='local'&&!!my.storage.repositoryUrl;
}
function isBindingName(server){
 return typeof server==='string'&&!!server.trim()&&!/^TODO/i.test(server);
}
function loadConfig(cwd,levels=['master','team','my']){
 require('../entities/entities').levels(levels,'requires.config');
 const files=[],read=(file,optional=true)=>{if(!fs.existsSync(inside(cwd,file))){if(optional)return null;throw new Error('Нет '+file);}files.push(file);const data=JSON.parse(fs.readFileSync(inside(cwd,file),'utf8'));if(!object(data)||data.schemaVersion!==2)throw new Error(file+': нужен schemaVersion 2');return data;};
 const master=loadMaster(cwd),my=levels.includes('my')?read(FILES.my):null;files.unshift(FILES.master);
 const schemas=require('./config-contract');
 if(my)validateValue(schemas.my,my);
 if(my){for(const key of Object.keys(my))if(!['schemaVersion','teamId','taskStores','codeStores','defaults','preferences','profile','storage','mcpNames'].includes(key))throw new Error('Неизвестное личное поле '+key);if(my.teamId!==null&&my.teamId!==undefined&&(typeof my.teamId!=='string'||!my.teamId.trim()||my.teamId==='TODO'))throw new Error('Неверный my.teamId');if(my.preferences!==undefined&&!object(my.preferences))throw new Error('preferences: нужен объект');}
 if(my&&[my.profile.name,my.profile.email].some(value=>/^TODO/.test(value)))throw new Error('profile: нужны подтверждённые имя и email');
 if(my?.storage?.mode==='repository'&&(!my.storage.repositoryUrl||/^TODO/.test(my.storage.repositoryUrl)))throw new Error('В режиме repository не указан адрес личного репозитория (storage.repositoryUrl).');
 if(hasLocalUrl(my))throw Object.assign(new Error('В режиме local поле storage.repositoryUrl должно отсутствовать.'),{code:'LOCAL_REPOSITORY_URL'});
 const team=!levels.includes('team')||my&&Object.hasOwn(my,'teamId')&&my.teamId===null?null:read(FILES.team);
 if(team){validateValue(schemas.team,team);for(const key of Object.keys(team))if(!['schemaVersion','team','taskStores','codeStores','defaults','mcpNames'].includes(key))throw new Error('Неизвестное командное поле '+key);if(!object(team.team)||typeof team.team.id!=='string'||!team.team.id.trim()||typeof team.team.name!=='string'||!Array.isArray(team.team.owners))throw new Error('team: нужны id, name, owners');}
 if(team&&!/^[a-z0-9]+$/.test(team.team.id))throw new Error('Неверный team.id');
 if(levels.includes('team')&&my?.teamId&&my.teamId!==team?.team.id)throw new Error('Выбранная команда '+my.teamId+' не совпадает с config/team/config.json');
 for(const [where,data]of [['team',team],['my',my]])if(data){for(const collection of ['taskStores','codeStores'])if(data[collection]!==undefined&&!Array.isArray(data[collection]))throw new Error(where+'.'+collection+': нужен массив');if(data.defaults!==undefined&&!object(data.defaults))throw new Error(where+'.defaults: нужен объект');for(const key of Object.keys(data.defaults||{}))if(!DEFAULTS.has(key))throw new Error('Неизвестный default '+where+'.'+key);}
 const result={schemaVersion:2,team:team?.team||null,teamId:team?.team.id||null,taskStores:[],codeStores:[],defaults:{...(levels.includes('master')?master.defaults:{}),...team?.defaults,...my?.defaults},execution:{...master.execution},preferences:my?.preferences||{},profile:my?.profile||null,storage:my?.storage||null,files,origins:{},mcpServersAlias:master.mcpServersAlias||{},mcpNames:{}};
 function scan(value,scope){if(!value||typeof value!=='object')return;for(const [key,item]of Object.entries(value)){if(/token|password|passwd|secret|api[-_]?key|authorization/i.test(key))throw new Error('Секреты не хранятся в '+scope);if(scope==='team'&&/^(localPath|checkoutPath|workdir|cwd)$/i.test(key))throw new Error('Локальные пути компьютера не хранятся в team');scan(item,scope);}}
 scan(team,'team');scan(my,'my');
 for(const [where,data]of [['team',team],['my',my]])for(const [service,server]of Object.entries(data?.mcpNames||{})){
  if(!isBindingName(server))throw new Error(where+'.mcpNames.'+service+': нужно имя поднятого сервера');
  result.mcpNames[service]={server,level:where};
 }
 for(const [slot,key]of [['taskStore','project'],['codeStore','repository']])if(my?.defaults?.[slot]&&my.defaults[slot]!==team?.defaults?.[slot]&&!Object.hasOwn(my.defaults,key))delete result.defaults[key];
 const ids=new Set();
 for(const [where,data]of [['team',team],['my',my]])for(const collection of ['taskStores','codeStores'])for(const entry of data?.[collection]||[]){if(!object(entry)||typeof entry.id!=='string'||!entry.id.trim())throw new Error(collection+': нужен непустой id');if(ids.has(entry.id))throw new Error('повтор id '+entry.id+': личные записи не переопределяют командные');ids.add(entry.id);result[collection].push({...entry});result.origins[entry.id]=where;}
 // Selection values are checked by the caller against the explicitly selected store.
 return result;
}
function selectedStore(config,slot,explicit){
 const collection=slot==='taskStore'?'taskStores':slot==='codeStore'?'codeStores':null;if(!collection)throw new Error('Неизвестный тип подключения');
 const id=explicit??config.defaults[slot],entry=config[collection].find(item=>item.id===id);
 if(!entry)throw new Error('не найдена выбранная запись '+collection+': '+(id||'id не задан')+'; нужна настройка');
 if(entry.enabled===false)throw new Error('подключение '+id+' выключено');return entry;
}
function selectedResource(config,slot,entry){
 const key=slot==='taskStore'?'project':'repository';
 if(entry.id!==config.defaults[slot]||!config.defaults[key])return undefined;
 const value=config.defaults[key];
 const known=slot==='taskStore'?entry.projects?.includes(value):entry.repositories?.some(repo=>`${repo.projectKey}/${repo.slug}`===value);
 if(!known)throw new Error('defaults.'+key+': ресурс не входит в выбранное подключение '+entry.id);return value;
}
// Запрос объявляет два списка разного происхождения. configFields — поля записи подключения,
// которые обязана содержать настройка своего уровня. taskFields — роли поля задачи: их номер в
// начале прогона даёт сама инсталляция чтением списка полей, поэтому в настройках номера нет ни на
// одном уровне. Пути taskFields.<роль> пришли из прежней формы запроса: от записи их больше не
// требуют (иначе перевод запроса на роли нельзя было бы сделать раньше, чем удалён блок настроек),
// вместо этого проверка называет их предупреждением.
const LEGACY_ROLE_FIELD=/^taskFields\.[A-Za-z0-9]+$/;
function querySpec(cwd,processName,params){
 if(!params.queryFile)return {fields:[],roles:[],legacy:[]};
 require('../actions/query-file').queryFile(cwd,processName,params.queryFile);
 const parsed=require('../core/markdown').parseFrontmatter(fs.readFileSync(inside(cwd,params.queryFile),'utf8'));
 if(parsed.error)throw new Error(parsed.error);
 const declared=parsed.data?.configFields||[];
 if(!Array.isArray(declared)||declared.some(field=>typeof field!=='string'||!field.trim()))throw new Error('configFields запроса: нужен список полей');
 const roles=parsed.data?.taskFields||[];
 if(!Array.isArray(roles)||roles.some(role=>typeof role!=='string'||!/^[a-z][A-Za-z0-9]*$/.test(role)))throw new Error('taskFields запроса: нужен список ролей вида ke, startDate');
 return {fields:declared.filter(field=>!LEGACY_ROLE_FIELD.test(field)),legacy:declared.filter(field=>LEGACY_ROLE_FIELD.test(field)),roles:[...new Set(roles)]};
}
// Гейт не читает сеть и не зависит от режима: live, local и demo получают одну и ту же проверку,
// иначе «промах в имени поля» был бы виден только ручному live-старте.
function requireQueryRoles(cwd,processName,params,options={}){
 const {roles}=querySpec(cwd,processName,params);
 if(!roles.length)return;
 const model=require('../entities/process-model').processModel(fs.readFileSync(inside(cwd,`processes/${processName}/PROCESS.md`),'utf8'));
 require('../entities/context').requireFieldRoles(cwd,roles,model.data.requires?.context||[],{processName,instance:options.instance||null});
}
// Дескриптор выбранной записи для привязки роли к инсталляции: имя из fieldInstance, адрес из baseUrl.
// Запись без обоих полей привязку не задаёт — роль сверяется только по факту подтверждения.
function instanceRef(config,slot,id){
 const entry=(config[slot==='taskStore'?'taskStores':'codeStores']||[]).find(item=>item.id===id);
 return entry?{id:entry.id,baseUrl:entry.baseUrl,mcpServer:entry.mcpServer,fieldInstance:entry.fieldInstance}:null;
}
function requiredFields(cwd,processName,params,options={}){
 const spec=querySpec(cwd,processName,params);
 requireQueryRoles(cwd,processName,params,options);
 return [...new Set(['baseUrl',...spec.fields])];
}
// Значение mcpServer — либо алиас системы из mcpServersAlias, либо имя поднятого сервера.
// Суффикс -alias — единственный признак алиаса: он виден в самой записи настройки, поэтому
// уровень владения на правило не влияет. Алиас резолвится конфигом, остальное берётся как имя.
const ALIAS_SUFFIX='-alias';
function isAlias(value){return String(value).endsWith(ALIAS_SUFFIX);}
// Подключение в настройке записано либо именем, либо путём к его описанию. Имя нормализует это место:
// план обновления копии считает риски подключений по тому же идентификатору, а не по своему правилу.
function adapterName(value){return String(value).replace(/^adapters\//,'').replace(/\/ADAPTER\.md$/,'');}
function resolveService(config,value,override,options={}){
 const names=config.mcpNames||{},alias=String(value),aliases=config.mcpServersAlias||{};
 const known=isAlias(alias);
 if(known&&!Object.hasOwn(aliases,alias))throw new Error(`алиас «${alias}» не объявлен в mcpServersAlias ${FILES.master}${similarAliases(alias,Object.keys(aliases))}`);
 // Параметр шага — первое звено цепочки для обоих видов значения: прогон идёт в названный им
 // сервер, а запись настройки остаётся прежней.
 if(override!==undefined&&override!==null&&override!=='')return {service:known?alias:null,server:String(override),source:'параметр шага',literal:true};
 if(!known)return {service:null,server:alias,source:`прямое имя сервера${options.level?' из '+options.level:''}`,literal:true};
 if(names[alias])return {service:alias,server:names[alias].server,source:names[alias].level+'/mcpNames'};
 const fallback=aliases[alias].defaultServer;
 if(fallback)return {service:alias,server:fallback,source:'defaultServer'};
 throw new Error(`алиас «${alias}» не привязан: задайте mcpNames.${alias} в ${FILES.my} (секции поставки у этого алиаса нет)`);
}
// Подсказка сравнивает имена без суффикса и по их длине: «забыл -alias» находится сразу, а
// произвольное имя личного сервера не должно притягивать похожий алиас справочника.
function similarAliases(name,wanted){
 const bare=String(name).replace(/-alias$/,'');
 const close=wanted.filter(candidate=>{const short=candidate.replace(/-alias$/,'');return distance(bare,short)<=Math.max(2,Math.floor(short.length/4));});
 return close.length?'; похожие алиасы: '+close.join(', '):'';
}
// Имя почти совпало: опечатка ищется по расстоянию, чтобы подсказка была точной.
function similarNames(name,wanted){
 const close=wanted.filter(candidate=>distance(name,candidate)<=Math.max(2,Math.floor(candidate.length/4)));
 return close.length?'; похожие имена: '+close.join(', '):'';
}
function distance(a,b){
 const row=[...Array(b.length+1).keys()];
 for(let i=1;i<=a.length;i++){let previous=row[0];row[0]=i;for(let j=1;j<=b.length;j++){const saved=row[j];row[j]=Math.min(row[j]+1,row[j-1]+1,previous+(a[i-1]===b[j-1]?0:1));previous=saved;}}
 return row[b.length];
}
function resolveStore(cwd,config,slot,explicit,fields=[],serverOverride=undefined,listsFields=false){
 const entry=selectedStore(config,slot,explicit),collection=slot+'s';
 function values(obj,parts){if(!parts.length)return [obj];const [part,...rest]=parts;if(part.endsWith('[]')){const list=obj?.[part.slice(0,-2)];return Array.isArray(list)&&list.length?list.flatMap(item=>values(item,rest)):[undefined];}return values(obj?.[part],rest);}
 const empty=value=>value==null||value===''||typeof value==='string'&&/^TODO/i.test(value)||Array.isArray(value)&&(!value.length||value.some(empty));
 const missing=[];
 for(const field of ['adapter','mcpServer',...fields]){if(field.startsWith('modules[]')&&Array.isArray(entry.modules)&&!entry.modules.length)continue;if(values(entry,field.split('.')).some(empty))missing.push(`${collection}[${entry.id}].${field} не заполнено`);}
 if(missing.length)throw new Error(missing.join('; '));
 // Заявленные возможности не доказывают наличие инструмента, но список без listFields означает, что
 // подключение не обещает чтение списка полей: номер поля роли брать будет неоткуда.
 if(listsFields&&slot==='taskStore'&&Array.isArray(entry.capabilities)&&!entry.capabilities.includes('listFields'))throw new Error(`${collection}[${entry.id}].capabilities: для ролей полей нужен listFields — номер поля даёт чтение списка полей инсталляции`);
 const name=adapterName(entry.adapter);
 if(!/^[a-z0-9][a-z0-9-]*$/.test(name))throw new Error('Неверный адаптер '+entry.adapter);
 const adapterFile=`adapters/${name}/ADAPTER.md`;
 if(!fs.existsSync(inside(cwd,adapterFile)))throw new Error('нет подключения '+entry.adapter);
 // serverOverride — параметр шага <слот>McpServer: имя поднятого сервера для этого прогона.
 const provided=serverOverride!==undefined&&serverOverride!==null&&serverOverride!=='';
 if(provided&&/TODO/i.test(String(serverOverride)))throw new Error(slot+'McpServer: нужно имя поднятого сервера, а не TODO');
 // Алиас в этом параметре означал бы вызов mcp__<алиас>__*: справочник систем разрешает конфиг,
 // а прогон называет поднятое имя — иначе план уходит несуществующему серверу молча.
 if(provided&&isAlias(serverOverride)){
  const alias=String(serverOverride),aliases=config.mcpServersAlias||{},declared=Object.hasOwn(aliases,alias);
  let resolves='';
  if(declared){try{resolves=`: этот алиас разрешается в «${resolveService(config,alias).server}»`;}catch{resolves=': алиас пока ни на что не привязан';}}
  throw new Error(slot+'McpServer: нужно имя поднятого сервера, а не алиас «'+alias+'»'+resolves+(declared?'':similarAliases(alias,Object.keys(aliases))));
 }
 const binding=resolveService(config,String(entry.mcpServer),serverOverride,{level:config.origins[entry.id]});
 return {id:entry.id,configFile:FILES[config.origins[entry.id]],adapterFile,mcpServer:binding.server,mcpService:binding.service,mcpSource:binding.source,mcpLiteral:!!binding.literal,fields,settings:entry};
}
function resolveProcess(cwd,name,params={},overrides=params){
 const {processModel,NAME}=require('../entities/process-model'),{stepParams,childParams,action,processSettings}=require('../entities/process-dependencies');
 if(!NAME.test(name||'')||!object(params))throw new Error('Нужны имя процесса и объект параметров');
 const configFiles=new Set(),connections=[],missing=[],visiting=new Set(),paramOrigins={},maxDepth=loadMaster(cwd).execution.maxProcessDepth;
 // Снимок объявленных уровней берётся один раз за проход: набор уровней задаёт процесс, а шаги и
 // слоты спрашивают его заново на каждой итерации, и каждый вопрос — это чтение master/team/my
 // с валидацией контракта. Ошибки не кэшируются: следующая итерация получит её так же, как сейчас.
 const configCache=new Map();
 function levelsConfig(levels){
  const key=levels.join(',');
  if(!configCache.has(key))configCache.set(key,loadConfig(cwd,levels));
  return configCache.get(key);
 }
 function visit(process,inherited,depth){
  if(visiting.has(process)||depth>=maxDepth)throw new Error('Цикл или глубина подпроцессов');visiting.add(process);
  const model=processModel(fs.readFileSync(inside(cwd,`processes/${process}/PROCESS.md`),'utf8'));
  if(model.errors.length)throw new Error(model.errors.join('; '));
  require('../entities/entities').declarations(cwd,process,model);
  const settings=processSettings(cwd,process,model);
  for(const file of settings.files)configFiles.add(file);
  for(const [key,rel]of Object.entries(settings.origins))paramOrigins[process+':'+key]=rel;
  const values={...model.data.params,...settings.params,...inherited};
  for(const step of model.steps){
   if(step.kind==='process'){visit(step.ref,childParams(cwd,model,step,values,{},overrides),depth+1);continue;}
   if(step.kind!=='action')continue;
   const meta=action(cwd,step.ref);if(meta.kind==='transform')continue;
   for(const slot of ['taskStore','codeStore'].filter(slot=>meta.consumes.params.includes(slot))){
    try{
     const levels=model.data.requires?.config||[];if(!levels.length)throw new Error('requires.config не объявлен для сетевого шага');
     const config=levelsConfig(levels),effective=stepParams(values,step,overrides,{},meta.defaults),spec=querySpec(cwd,process,effective),fields=requiredFields(cwd,process,effective);
     for(const file of config.files)configFiles.add(file);
     const selected=resolveStore(cwd,config,slot,effective[slot],fields,effective[slot+'McpServer'],spec.roles.length>0);
     connections.push({process,step:step.name,slot,...selected});
    }catch(error){missing.push({process,step:step.name,slot,reason:error.message});}
   }
  }
  visiting.delete(process);
 }
 visit(name,params,0);
 return {ready:missing.length===0,process:name,configFiles:[...configFiles],connections,paramOrigins,legacySettings:[...configFiles].filter(file=>/^config\/(master|team|my)\/processes\//.test(file)),readFiles:[...new Set(connections.map(item=>item.adapterFile))],missing,note:'Доступность MCP-инструментов проверяется отдельно в среде агента.'};
}
module.exports={FILES,hasLocalUrl,loadMaster,loadConfig,isBindingName,selectedStore,selectedResource,querySpec,requireQueryRoles,instanceRef,requiredFields,adapterName,resolveService,isAlias,similarAliases,similarNames,resolveStore,resolveProcess};

// Исправление не требует показывать агенту исходный файл или адрес.
function removeLocalUrl(cwd){
 const {currentBranch,readGit}=require('../git/read');
 const {atomic,lock}=require('../runtime/run-storage');
 const {savedStorage}=require('./setup-state');
 const file=inside(cwd,FILES.my);
 const release=lock(inside(cwd,'config/my'),true,'.access.lock');
 try{
  const original=fs.readFileSync(file,'utf8'),my=JSON.parse(original);
  if(currentBranch(cwd)!=='my'||my?.schemaVersion!==2||!hasLocalUrl(my))return false;
  const head=readGit(cwd,['rev-parse','--verify','HEAD^{commit}'],{required:true});
  const mode=savedStorage((args,maxBuffer)=>readGit(cwd,args,{maxBuffer}),head);
  if(mode!=='local'&&mode!=='missing')return false;
  if(currentBranch(cwd)!=='my'||readGit(cwd,['rev-parse','--verify','HEAD^{commit}'])!==head||
     fs.readFileSync(inside(cwd,FILES.my),'utf8')!==original)return false;
  delete my.storage.repositoryUrl;
  atomic(file,my);
  return true;
 }finally{release();}
}

if(require.main===module){
 try{
  const args=process.argv.slice(2);
  if(args[0]==='--remove-local-url'&&args.length===2&&args[1]==='--apply'){
   let changed=false;
   try{changed=removeLocalUrl(process.cwd());}catch{ /* Диагностика профиля не раскрывает его содержимое. */ }
   if(changed)console.log('Удалено лишнее поле storage.repositoryUrl. Повторите setup-status.');
   else{console.error('Не удалось подтвердить безопасное удаление поля. Проверьте ветку, режим хранения и состояние профиля через setup-status.');process.exitCode=1;}
  }else if(args[0]==='--migrate-process-settings'&&(args.length===1||args.length===2&&args[1]==='--apply')){
   const result=require('./migrate-process-settings').migrate(process.cwd(),{apply:args[1]==='--apply'});console.log(JSON.stringify(result,null,2));if(!result.ready)process.exitCode=1;
  }else if(args[0]==='--rollback-process-settings'&&args.length===2)console.log(JSON.stringify(require('./migrate-process-settings').rollback(process.cwd(),args[1]),null,2));
  else if(args.length===1&&args[0]==='--json')console.log(JSON.stringify(loadConfig(process.cwd()),null,2));
  else if(args[0]==='--process'&&args[1]&&(args.length===2||args.length===4&&args[2]==='--params')){
   const params=args[2]?JSON.parse(fs.readFileSync(args[3],'utf8')):{};
   const result=resolveProcess(process.cwd(),args[1],params);console.log(JSON.stringify(result,null,2));if(!result.ready)process.exitCode=1;
  }else throw new Error('Использование: node tools/kit.js config --json | --remove-local-url --apply | --process <имя> [--params <JSON-файл>] | --migrate-process-settings [--apply] | --rollback-process-settings <id>');
 }catch(error){console.error(error.message);process.exitCode=1;}
}
