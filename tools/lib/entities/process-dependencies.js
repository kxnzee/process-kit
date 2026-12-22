'use strict';
// Resolve declared files only. Does not execute steps, inspect expected data or choose branches.
const fs=require('node:fs');
const {inside}=require('../core/safe-path'),{processModel,NAME,allowedReference}=require('./process-model'),{parseFrontmatter}=require('../core/markdown'),{loadContract}=require('../contracts/value-contract');
function fileParam(meta,key){
 return /File$/.test(key)||['inputs','resultContract','data','records'].includes(key)||key==='text'&&meta.runtime&&meta.consumes.params.includes('inputText');
}
function literalParams(meta){
 const list=Object.hasOwn(meta.consumes||{},'literalParams')?meta.consumes.literalParams:[];
 if(!Array.isArray(list)||list.some(key=>typeof key!=='string'||!meta.consumes?.params?.includes(key))||new Set(list).size!==list.length)throw new Error('consumes.literalParams: нужен список уникальных имён из consumes.params');
 if(list.some(key=>fileParam(meta,key)))throw new Error('Файловый параметр нельзя объявить literalParams');
 return list;
}
function action(cwd,name){
 if(!NAME.test(name||''))throw new Error('Неверное действие');const data=parseFrontmatter(fs.readFileSync(inside(cwd,`actions/${name}/ACTION.md`),'utf8')).data;
 if(!data||data.name!==name||!data.produces||typeof data.produces!=='object'||Array.isArray(data.produces)||Object.keys(data.produces).length!==1||Object.entries(data.produces).some(([key,value])=>!NAME.test(key)||typeof value!=='string'||!value.trim()))throw new Error('Неверное определение действия '+name);
 if(!['source','transform','act'].includes(data.kind)||!data.consumes||!['artifacts','params'].every(k=>Array.isArray(data.consumes[k])&&data.consumes[k].every(v=>typeof v==='string')&&new Set(data.consumes[k]).size===data.consumes[k].length))throw new Error('Неверный вход действия '+name);
 literalParams(data);
 if(data.adapter==='environment-tool'&&data.kind!=='source')throw new Error('environment-tool допустим только для source');
 if(data.adapter==='environment-tool'&&data.consumes.params.some(p=>['taskStore','codeStore'].includes(p)))throw new Error('environment-tool не заменяет объявленное подключение');
 if(!data.contracts||Object.keys(data.contracts).length!==1||Object.keys(data.produces).some(k=>!Object.hasOwn(data.contracts,k)))throw new Error('Нужен контракт каждого выхода '+name);
 for(const ref of Object.values(data.contracts))if(ref!=='text'&&!/^contracts\/[a-z0-9][a-z0-9.-]*\.json$/.test(ref))throw new Error('Неверный путь контракта '+name);
 if(data.runtime&&data.runtime!=='runtime.js')throw new Error('runtime должен быть runtime.js');
 if(data.requiresFiles&&!Array.isArray(data.requiresFiles))throw new Error('requiresFiles: нужен список');
 return data;
}
function bind(value,params,artifacts={}){
 if(Array.isArray(value))return value.map(item=>bind(item,params,artifacts));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,bind(item,params,artifacts)]));
 if(typeof value!=='string')return value;
 const exact=value.match(/^\{params\.([^}]+)\}$/);if(exact)return params[exact[1]];
 if(/^[{[]/.test(value)){
  // JSON values can contain unquoted typed bindings, e.g. {"map":{params.map}}.
  // Replace only tokens outside JSON strings, parse JSON, then restore typed values.
  const references=new Map();let encoded='',quoted=false,escaped=false;
  for(let i=0;i<value.length;){
   const match=!quoted&&value.slice(i).match(/^\{(?:params\.([^}]+)|([a-z0-9-]+))\}/);
   if(match){
    const source=match[1]?params:artifacts,key=match[1]||match[2];
    if(match[1]&&!Object.hasOwn(source,key))throw new Error('Нет параметра JSON: '+key);
    const token='pk-binding-'+require('node:crypto').randomUUID();references.set(token,Object.hasOwn(source,key)?source[key]:match[0]);encoded+=JSON.stringify(token);i+=match[0].length;continue;
   }
   const ch=value[i++];encoded+=ch;
   if(escaped){escaped=false;continue;}if(quoted&&ch==='\\'){escaped=true;continue;}if(ch==='"')quoted=!quoted;
  }
  function expand(item){
   if(typeof item==='string'&&references.has(item))return references.get(item);
   if(Array.isArray(item))return item.map(expand);
   if(item&&typeof item==='object')return Object.fromEntries(Object.entries(item).map(([key,entry])=>[key,expand(entry)]));
   return bind(item,params,artifacts);
  }
  try{return expand(JSON.parse(encoded));}catch(error){if(!(error instanceof SyntaxError))throw error;}
 }
 return value.replace(/\{params\.([^}]+)\}|\{([a-z0-9-]+)\}/g,(text,key,artifact)=>key?(params[key]??text):(artifacts[artifact]??text));
}
function stepParams(params,step,overrides={},artifacts={},defaults={}){
 const scope={...defaults,...params,...overrides};
 return {...scope,...Object.fromEntries(Object.entries(step.params).map(([key,value])=>[key,bind(value,scope,artifacts)])),...overrides};
}
function childParams(cwd,parent,step,params,artifacts={},overrides={},resolveParams=declaredParams){
 const child=processModel(fs.readFileSync(inside(cwd,`processes/${step.ref}/PROCESS.md`),'utf8'));
 const scope={...params,...overrides};
 return {...params,...resolveParams(cwd,step.ref,child),...Object.fromEntries(Object.entries(step.params).map(([key,value])=>[key,bind(value,scope,artifacts)])),...overrides};
}
// Файл настроек ближнего уровня заменяет процессу его собственные значения params,
// но не то, что в него передал вызывающий процесс или человек явным аргументом.
function processSettings(cwd,name,model){
 return require('../config/process-settings').merge(cwd,name,Object.keys(model.data.params||{}),model.data.requires?.config||[]);
}
function declaredParams(cwd,name,model){
 return {...model.data.params,...processSettings(cwd,name,model).params};
}
const resourceParams=['resultContract','rulesFile','rendererFile','templateFile','queryFile','styleFile'];
// Explicit data inputs are pinned by each Run, but are not executable definition resources.
// Keep this inventory static: no runtime hooks or user-selected modules are loaded here.
const runtimeInputFormat=file=>/\.(json|xlsx)$/i.test(file);
function runtimeInputFiles(cwd,name,params={},overrides=params,{includeDefaults=false}={}){
 const files=new Set(),protectedFiles=new Set();
 const maxDepth=require('../config/config').loadMaster(cwd).execution.maxProcessDepth;
 function visit(name,inherited,stack=[]){
  if(!NAME.test(name||''))throw new Error('Неверное имя процесса');
  if(stack.includes(name)||stack.length>=maxDepth)throw new Error('Цикл или глубина подпроцессов');
  const model=processModel(fs.readFileSync(inside(cwd,`processes/${name}/PROCESS.md`),'utf8'));
  const inputs=model.data.runtimeInputs||[],declared=model.data.params||{},configured=declaredParams(cwd,name,model),values={...configured,...inherited};
  if(!Array.isArray(inputs)||new Set(inputs).size!==inputs.length||inputs.some(key=>typeof key!=='string'||!Object.hasOwn(declared,key)||['dataFile','input',...resourceParams].includes(key)))throw new Error('runtimeInputs: нужны уникальные имена объявленных параметров данных');
  // При передаче защищаем также собственные входы подпроцесса, замещённые вызывающим шагом.
  for(const key of inputs)for(const file of includeDefaults?new Set([declared[key],configured[key],values[key]]):[values[key]]){
   if(file==='')continue;
   if(typeof file!=='string'||!file.startsWith(`processes/${name}/data/`)||!runtimeInputFormat(file)||file.includes('\\')||file.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('runtimeInputs: нужен JSON/XLSX из data/ своего процесса: '+key);
   inside(cwd,file);files.add(file);
  }
  for(const step of model.steps.filter(step=>step.kind==='action')){
   const meta=action(cwd,step.ref),effective=stepParams(values,step,overrides,{},meta.defaults);
   for(const file of meta.requiresFiles||[])protectedFiles.add(file);
   for(const key of resourceParams)if(typeof effective[key]==='string')protectedFiles.add(effective[key]);
   for(const file of Object.values(meta.contracts))if(file!=='text')protectedFiles.add(`actions/${step.ref}/${file}`);
  }
  const children=new Set(model.data.requires?.processes||[]);
  for(const step of model.steps.filter(step=>step.kind==='process')){children.delete(step.ref);visit(step.ref,childParams(cwd,model,step,values,{},overrides),[...stack,name]);}
  for(const ref of children)visit(ref,childParams(cwd,model,{ref,params:{}},values,{},overrides),[...stack,name]);
 }
 visit(name,params);
 for(const file of files)if(protectedFiles.has(file))throw new Error('runtimeInputs не может исключать ресурс определения: '+file);
 return [...files].sort();
}
// Freeze the shipped implementation, including transitive helpers, without loading it.
// A conservative inventory avoids maintaining a second, incomplete import graph.
function runtimeFiles(cwd){
 const files=['tools/kit.js'];
 function visit(folder){for(const entry of fs.readdirSync(inside(cwd,folder),{withFileTypes:true})){
  const file=folder+'/'+entry.name;inside(cwd,file);
  if(entry.isDirectory())visit(file);else files.push(file);
 }}
 visit('tools/lib');return files.sort();
}
// Опись для передачи работает без runtime.js. Ссылки на результаты шагов
// разрешатся во время запуска и не являются файлами определения.
function staticResources(name,meta,params,onResource){
 for(const file of meta.requiresFiles||[])onResource(name,file,'requiresFiles');
 const keys=meta.consumes.params;
 function input(value){
  if(typeof value==='string'&&value&&!/^\{[a-z0-9-]+\}$/.test(value))onResource(name,value,'input');
 }
 for(const key of keys){
  if(!fileParam(meta,key)||key==='dataFile'||!params[key])continue;
  if(key==='text'&&params.inputText!==undefined)continue;
  if(typeof params[key]==='string'&&/^\{[a-z0-9-]+\}$/.test(params[key]))continue;
  // Вложенные пути зависят от входов и выходов контракта. Обычный manifestFile
  // другого формата передаётся как файл, без чтения его содержимого.
  if(key==='inputs'&&keys.includes('rulesFile')&&keys.includes('resultContract')&&Object.hasOwn(meta.produces,'data')){
   for(const file of Object.values(require('../actions/action-support').object(params.inputs)))input(file);
  }else if(key==='manifestFile'&&keys.includes('records')&&Object.hasOwn(meta.produces,'rules-checks')){
   onResource(name,params[key],'rulesManifest');
  }else if(resourceParams.includes(key)||['checksFile','methodologyAdapterFile'].includes(key)){
   onResource(name,params[key],key);
  }else input(params[key]);
 }
 if(Object.hasOwn(meta.produces,'methodology-check')&&keys.includes('methodologyAdapterFile')&&keys.includes('parameters')&&params.parameters&&!literalParams(meta).includes('parameters')){
  const notes=require('../actions/action-support').object(params.parameters).methodologyNotes;
  if(notes)onResource(name,notes,'methodologyNotes');
 }
}
// Вложенные ссылки читаем как данные только после проверки пути и исключения входов запуска.
function manifestResources(cwd,file){
 // У личного действия с теми же портами формат может отличаться.
 let list;
 try{list=require('../actions/action-support').read(cwd,file);}
 catch(error){if(error instanceof SyntaxError)return [];throw error;}
 if(!Array.isArray(list)||!list.every(row=>typeof row?.rulesFile==='string'&&row.rulesFile))return [];
 return list.map(row=>row.rulesFile);
}
// Static owner inventory: safe to compare before loading any definition hooks.
function definitionFiles(cwd,name,params={},overrides=params){
 return staticFiles(cwd,name,{params,overrides});
}
function staticFiles(cwd,name,{params={},overrides=params,resolveParams=declaredParams,onProcess,onResource}={}){
 const files=new Set(),maxDepth=require('../config/config').loadMaster(cwd).execution.maxProcessDepth;
 function tree(folder){for(const entry of fs.readdirSync(inside(cwd,folder),{withFileTypes:true})){const file=folder+'/'+entry.name;if(file.endsWith('/publication.json'))continue;if(entry.isDirectory())tree(file);else{inside(cwd,file);files.add(file);}}}
 function visit(name,inherited,stack=[]){
  if(!NAME.test(name||''))throw new Error('Неверное имя процесса');
  if(stack.includes(name)||stack.length>=maxDepth)throw new Error('Цикл или глубина подпроцессов');
  const file=`processes/${name}/PROCESS.md`;files.add(file);
  const model=processModel(fs.readFileSync(inside(cwd,file),'utf8')),values={...resolveParams(cwd,name,model),...inherited};
  onProcess?.(name,model,values);
  if(model.data.authoringPlan!==undefined)files.add(require('./authoring-plan').file(name));
  if(model.data.branchRule){
   const rules=`processes/${name}/rules`;
   if(onResource)onResource(name,`processes/${name}/${model.data.branchRule}`,'branchRule');
   if(!onResource||fs.existsSync(inside(cwd,rules)))tree(rules);
  }
  for(const ref of model.data.requires?.actions||[]){if(!NAME.test(ref))throw new Error('Неверное действие');tree('actions/'+ref);}
  // При передаче подставляем пустые входы запуска до разрешения параметров шага.
  // Буквальный путь остаётся обязательным, даже если совпадает с входом по умолчанию.
  const fixed=onResource&&model.data.runtimeInputs?.length
   ?{...values,...Object.fromEntries(model.data.runtimeInputs.map(key=>[key,'']))}:values;
  for(const step of model.steps.filter(s=>s.kind==='action')){
   const meta=action(cwd,step.ref),effective=stepParams(fixed,step,overrides,{},meta.defaults);
   if(onResource)staticResources(name,meta,effective,onResource);
   for(const key of ['rulesFile','rendererFile'])if(meta.consumes.params.includes(key)&&effective[key]!==undefined){
    const selected=effective[key];
    if(typeof selected!=='string'||!/^(processes|actions)\/[a-z0-9][a-z0-9-]*\/.+\.js$/.test(selected))throw new Error(key+': нужен JS-модуль владельца Process/Action');
    // Только отсутствующий личный модуль уже отмечен в описи как обязательный.
    if(onResource&&/^(processes|actions)\/my-/.test(selected)&&!fs.existsSync(inside(cwd,selected)))continue;
    require('../actions/action-support').resource(cwd,name,selected,model.data.requires);
    // Collect the selected module and colocated helpers as data, before any require().
    tree(selected.slice(0,selected.lastIndexOf('/')));
   }
  }
  const declared=new Set(model.data.requires?.processes||[]);
  for(const step of model.steps.filter(s=>s.kind==='process')){declared.delete(step.ref);visit(step.ref,childParams(cwd,model,step,fixed,{},overrides,resolveParams),[...stack,name]);}
  for(const ref of declared)visit(ref,childParams(cwd,model,{ref,params:{}},fixed,{},overrides,resolveParams),[...stack,name]);
 }
 visit(name,params);return [...files].sort();
}
function dependencies(cwd,name,params={},mode='local',extras=[],overrides=params,options={}){
 const files=new Set(),visiting=new Set();const include=file=>{const full=inside(cwd,file);if(!fs.statSync(full).isFile())throw new Error('Нет файла '+file);files.add(file);return fs.readFileSync(full,'utf8');};
 function entityFiles(folder){for(const item of fs.readdirSync(inside(cwd,folder),{withFileTypes:true})){const file=folder+'/'+item.name;if(item.isDirectory())entityFiles(file);else include(file);}}
 const maxDepth=require('../config/config').loadMaster(cwd).execution.maxProcessDepth;include('config/master/config.json');
 function visit(process,values,depth=0){
  if(!NAME.test(process)||visiting.has(process)||depth>=maxDepth)throw new Error('Цикл или глубина подпроцессов');visiting.add(process);
  const model=processModel(include(`processes/${process}/PROCESS.md`));require('./entities').declarations(cwd,process,model);if(model.errors.length)throw new Error(model.errors.join('; '));
  const settings=processSettings(cwd,process,model);for(const file of settings.files)include(file);values={...model.data.params,...settings.params,...values};
  if(model.data.branchRule){include(`processes/${process}/${model.data.branchRule}`);entityFiles(`processes/${process}/rules`);}
  for(const level of model.data.requires?.context||[])for(const file of require('./context').contextLevel(cwd,process,level))include(file);
  if(model.data.requires?.context?.includes('team'))for(const file of require('../config/config').loadConfig(cwd).files)include(file);
  const config=mode==='live'&&model.data.requires?.config?.length?require('../config/config').loadConfig(cwd,model.data.requires.config):null;
  if(config)for(const file of config.files)include(file);
  for(const ref of model.data.requires?.actions||[])entityFiles('actions/'+ref);
  for(const step of model.steps){
   if(step.kind==='process'){if(!allowedReference(process,step.ref))throw new Error('Ссылка вниз по уровням');visit(step.ref,childParams(cwd,model,step,values,{},overrides),depth+1);continue;}
   if(step.kind!=='action')continue;
   if(!allowedReference(process,step.ref))throw new Error('Ссылка вниз по уровням');include(`actions/${step.ref}/ACTION.md`);const meta=action(cwd,step.ref);
   const effective=stepParams(values,step,overrides,{},meta.defaults);
   for(const [key,folder]of Object.entries({query:'queries',template:'templates',rule:'rules'}))if(meta.consumes?.params?.includes(key)){
    const selected=effective[key];if(!NAME.test(selected||'')||!allowedReference(process,selected))throw new Error('Неверный/отсутствующий '+key+' для '+step.ref);include(`actions/${step.ref}/${folder}/${selected}.md`);
   }
   const context={cwd,processName:process,actionName:step.ref,meta,params:effective,mode,preflight:true,generatedInput:options.generatedInput};
   if(meta.runtime)include(`actions/${step.ref}/${meta.runtime}`);
   for(const file of meta.requiresFiles||[])include(file);
   const policy=require('../actions/action-runtime').runtime(cwd,step.ref,meta);
   for(const file of policy.dependencies?.(context)||[])include(file);
   const recipe=fs.readFileSync(inside(cwd,`actions/${step.ref}/ACTION.md`),'utf8');
   for(const m of recipe.matchAll(/(?:^|[\s`(])((?:rules|templates|queries)\/[a-z0-9][a-z0-9.-]*\.md)/gm))include(`actions/${step.ref}/${m[1]}`);
   for(const ref of Object.values(meta.contracts))if(ref.startsWith('contracts/')){include(`actions/${step.ref}/${ref}`);loadContract(cwd,`actions/${step.ref}/${ref}`);}
   if(mode==='live'&&meta.kind!=='transform')for(const slot of ['taskStore','codeStore'])if(meta.consumes.params.includes(slot)){
    if(!config)throw new Error('requires.config не объявлен для сетевого шага');
    const fields=require('../config/config').requiredFields(cwd,process,effective);
    const roles=require('../config/config').querySpec(cwd,process,effective).roles;
    const selected=require('../config/config').resolveStore(cwd,config,slot,effective[slot],fields,effective[slot+'McpServer'],roles.length>0);include(selected.adapterFile);
   }
  }
  visiting.delete(process);
 }
 for(const file of runtimeInputFiles(cwd,name,params,overrides))include(file);
 for(const file of definitionFiles(cwd,name,params,overrides))include(file);
 visit(name,params);
 for(const file of extras)if(!files.has(file)){
  if(file.startsWith('context/'))require('../actions/action-support').resource(cwd,name,file);
  if(!/^(processes|actions|context|adapters|config|docs|tools)\//.test(file))throw new Error('Неверный дополнительный файл');include(file);
 }
 if(params.dataFile){if(mode!=='demo')throw new Error('dataFile только для demo');include(params.dataFile);}
 for(const file of runtimeFiles(cwd))include(file);
 return [...files].sort();
}
// Possible final ports; callers without an explicit alias can rely only on a single common port.
function resultPorts(cwd,name,stack=[]){
 if(stack.includes(name)||stack.length>=require('../config/config').loadMaster(cwd).execution.maxProcessDepth)throw new Error('Цикл подпроцессов');
 const model=processModel(fs.readFileSync(inside(cwd,`processes/${name}/PROCESS.md`),'utf8'));if(model.errors.length)throw new Error(model.errors.join('; '));
 const found=new Set(),visited=new Map(),children=new Map();
 const steps=new Map(model.steps.map(step=>[step.name,step]));
 function visit(at,last){
  if(at==='end'){if(last)found.add(last);return;}
  if(!visited.has(at))visited.set(at,new Set());
  const inputs=visited.get(at);
  if(inputs.has(last))return;
  inputs.add(last);
  const step=steps.get(at);
  if(step.kind==='branch'){for(const target of step.targets)visit(target,last);return;}
  if(step.kind==='process'){
   if(!children.has(step.ref))children.set(step.ref,resultPorts(cwd,step.ref,[...stack,name]));
   for(const port of children.get(step.ref))visit(step.next,step.artifact||port);
   return;
  }
  if(step.kind==='action'){const meta=action(cwd,step.ref);visit(step.next,step.artifact||Object.keys(meta.produces)[0]);}
 }
 visit(model.entry,null);return [...found];
}
module.exports={processSettings,declaredParams,runtimeInputFiles,runtimeInputFormat,literalParams,runtimeFiles,definitionFiles,staticFiles,manifestResources,dependencies,action,bind,stepParams,childParams,resultPorts};
