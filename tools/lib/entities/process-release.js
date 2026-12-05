#!/usr/bin/env node
'use strict';
// Definition authoring and lifecycle. Does not execute a process or publish to Git.
const fs=require('node:fs'),path=require('node:path');
const {inside}=require('../core/safe-path'),{root,validResultName,reservedRunResultName}=require('../core/paths');
const {validateDefinition}=require('./process-definition'),{dependencies}=require('./process-dependencies');
const {validateValue}=require('../contracts/value-contract');
const {atomic,hash,lock}=require('../runtime/run-storage');
const authoringExpectations={
 type:'object',
 properties:{
  __proto__:null,
  resultName:{type:'string',minLength:1},
  dataFiles:{type:'array',items:{type:'string',minLength:1}}
 },
 additionalProperties:false,
 anyOf:[{required:['resultName']},{required:['dataFiles']}]
};
const relevant=file=>/^(processes|actions|context)\//.test(file)&&!file.endsWith('/publication.json')&&!require('../config/process-settings').levelOf(file);
function publicationFiles(cwd,name,files,params={},overrides=params){
 const {runtimeInputFiles,definitionFiles}=require('./process-dependencies');
 const inputs=new Set(runtimeInputFiles(cwd,name,params,overrides));
 if(params.dataFile)inputs.add(params.dataFile);
 if(!inputs.size)return files;
 // A data file can also belong to the protected directory of a rules or renderer module.
 const protectedFiles=new Set(definitionFiles(cwd,name,params,overrides));
 return files.filter(file=>!inputs.has(file)||protectedFiles.has(file));
}
function snapshot(cwd,files){return Object.fromEntries([...new Set(files)].filter(relevant).sort().map(file=>[file,hash(fs.readFileSync(inside(cwd,file)))]));}
function validReceipt(receipt,process=receipt?.process){
 if(!receipt||receipt.schemaVersion!==1&&receipt.schemaVersion!==2||receipt.process!==process||!['validated','tested','published'].includes(receipt.status)||!receipt.files||Array.isArray(receipt.files)||!Object.hasOwn(receipt.files,`processes/${process}/PROCESS.md`))return false;
 if(receipt.schemaVersion===1){
  if(receipt.outputs!==undefined&&(!Array.isArray(receipt.outputs)||receipt.outputs.some(output=>typeof output!=='string'||!output)))return false;
  if(receipt.status!=='validated'&&(receipt.scope!=='local/demo'||!receipt.outputs?.length))return false;
 }else{
  if(Object.keys(receipt).some(key=>!['schemaVersion','process','status','scope','files'].includes(key)))return false;
  const scopes={validated:[undefined],tested:['local/demo'],published:['definition','local/demo']};
  if(!scopes[receipt.status].includes(receipt.scope))return false;
 }
 return Object.entries(receipt.files).every(([file,digest])=>relevant(file)&&/^[a-f0-9]{64}$/.test(digest));
}
function current(cwd,receipt,process=receipt?.process){
 try{
  if(!validReceipt(receipt,process))return false;
  return Object.entries(receipt.files).every(([file,digest])=>hash(fs.readFileSync(inside(cwd,file)))===digest);
 }catch(error){if(error.code==='ENOENT')return false;throw error;}
}
function readReceipt(file){
 try{return JSON.parse(fs.readFileSync(file,'utf8'));}
 catch(error){if(error.code==='ENOENT'||error instanceof SyntaxError)return null;throw error;}
}
function publicationRequired(process,message){
 return Object.assign(new Error(message),{recovery:{code:'publication-required',process}});
}
// Safe admission before deep validation or dependency hooks load definition JS.
function admitPublished(cwd,name,params={},overrides=params,stack=[]){
 const {NAME,processModel}=require('./process-model');
 if(!NAME.test(name||''))throw new Error('Неверный процесс');
 if(stack.includes(name)||stack.length>=require('../config/config').loadMaster(cwd).execution.maxProcessDepth)throw new Error('Цикл или глубина подпроцессов');
 const model=processModel(fs.readFileSync(inside(cwd,`processes/${name}/PROCESS.md`),'utf8'));
 if(model.data.publication!==undefined&&model.data.publication!=='required')throw new Error('publication: допускается только required; для перехода с legacy укажите required и выполните definition publish');
 const file=inside(cwd,`processes/${name}/publication.json`);
 const receipt=readReceipt(file);
 if(receipt?.status!=='published'||!current(cwd,receipt,name))throw publicationRequired(name,'Определение не опубликовано или изменилось после проверки: проверьте допуск через definition inspect');
 function covered(file){if(receipt.files[file]!==hash(fs.readFileSync(inside(cwd,file))))throw publicationRequired(name,'Выбранная зависимость не проверена при публикации: '+file);}
 for(const file of require('./process-dependencies').definitionFiles(cwd,name,params,overrides).filter(relevant))covered(file);
 const {childParams}=require('./process-dependencies'),values={...model.data.params,...params},declared=new Set(model.data.requires?.processes||[]);
 for(const step of model.steps.filter(s=>s.kind==='process')){declared.delete(step.ref);admitPublished(cwd,step.ref,childParams(cwd,model,step,values,{},overrides),overrides,[...stack,name]);}
 for(const ref of declared)admitPublished(cwd,ref,childParams(cwd,model,{ref,params:{}},values,{},overrides),overrides,[...stack,name]);
}
function assertPublished(cwd,name,files=[],params={},overrides=params){
 admitPublished(cwd,name,params,overrides);
 validateDefinition(cwd,name);
 const file=inside(cwd,`processes/${name}/publication.json`);
 const receipt=readReceipt(file);
 if(receipt?.status!=='published'||receipt.process!==name||!current(cwd,receipt))throw publicationRequired(name,'Определение не опубликовано или изменилось после проверки: проверьте допуск через definition inspect');
 for(const [file,digest]of Object.entries(snapshot(cwd,publicationFiles(cwd,name,files,params,overrides))))if(receipt.files[file]!==digest)throw publicationRequired(name,'Выбранная зависимость не проверена при публикации: '+file);
}
function assertPublishedTree(cwd,name,params,mode,overrides,files,options={}){
 admitPublished(cwd,name,params,overrides);
 const model=validateDefinition(cwd,name);
 assertPublished(cwd,name,files||dependencies(cwd,name,params,mode,[],overrides,options),params,overrides);
 const {childParams}=require('./process-dependencies');
 for(const step of model.steps.filter(s=>s.kind==='process')){
  const authorizedActs=require('../runtime/act-scope').forChild(options.authorizedActs,step.name);
  assertPublishedTree(cwd,step.ref,childParams(cwd,model,step,params,{},overrides),mode,overrides,undefined,{...options,authorizedActs});
 }
}
function lifecycle(cwd,operation,spec){
 if(operation==='inspect')return require('./process-inspect').inspect(cwd,spec);
 if(operation==='scaffold')return require('./process-scaffold').scaffold(cwd,spec);
 const model=validateDefinition(cwd,spec.process);
 const dir=inside(cwd,`processes/${spec.process}`),file=inside(dir,'publication.json');
 if(operation==='status'){
  const receipt=readReceipt(file),valid=current(cwd,receipt,spec.process);
  return {process:spec.process,status:valid?receipt.status:'draft',policy:model.data.publication||'required',scope:valid?receipt.scope||null:null};
 }
 if(!['validate','test','publish'].includes(operation))throw new Error('Нужна операция scaffold/inspect/validate/test/publish/status');
 const locks=inside(cwd,'.history/publication-locks');
 fs.mkdirSync(locks,{recursive:true});
 const release=lock(locks,true,spec.process);
 try{return writeReceipt(cwd,operation,spec,model,file);}finally{release();}
}
function verifyAuthoringExpectations(dir,model,expect){
 try{validateValue(authoringExpectations,expect);}
 catch(error){throw new Error('Некорректный expect. '+error.message);}
 if(Object.hasOwn(expect,'resultName')){
  if(!validResultName(expect.resultName)||reservedRunResultName(expect.resultName))throw new Error('expect.resultName: нужно допустимое имя итогового файла');
  if(model.data.resultName!==expect.resultName)throw new Error('Имя в PROCESS.md не совпало с поручением: ожидалось '+expect.resultName+', указано '+(model.data.resultName??'нет поля resultName'));
 }
 if(Object.hasOwn(expect,'dataFiles')){
  const expected=expect.dataFiles;
  if(new Set(expected).size!==expected.length||expected.some(file=>!file.startsWith('data/')||/[\\:\0]/.test(file)||file.split('/').some(part=>!part||part==='.'||part==='..')))throw new Error('expect.dataFiles: нужен список уникальных путей data/ процесса');
  const data=inside(dir,'data');
  const entries=fs.existsSync(data)?fs.readdirSync(data,{withFileTypes:true,recursive:true}):[];
  const actual=new Set(entries.filter(entry=>!entry.isDirectory()).map(entry=>path.relative(dir,path.join(entry.parentPath,entry.name)).split(path.sep).join('/')));
  const missing=expected.filter(file=>!actual.has(file));
  const allowed=new Set(expected),extra=[...actual].filter(file=>!allowed.has(file)).sort();
  if(missing.length||extra.length)throw new Error('Файлы data/ не совпали с поручением. '+[missing.length&&'Отсутствуют: '+missing.join(', '),extra.length&&'Лишние: '+extra.join(', ')].filter(Boolean).join('. '));
  for(const file of expected)if(!fs.statSync(inside(dir,file)).isFile())throw new Error('Ожидался файл '+file);
 }
}
function writeReceipt(cwd,operation,spec,model,file){
 const previous=readReceipt(file);
 const valid=current(cwd,previous,spec.process);
 if(spec.expect!==undefined)verifyAuthoringExpectations(path.dirname(file),model,spec.expect);
 let receipt;
 const checkedPublish=operation==='publish'&&(spec.expect!==undefined||spec.outputs!==undefined);
 if(operation==='test'||checkedPublish){
  if(checkedPublish&&(spec.params!==undefined||spec.mode!==undefined))throw new Error('Для публикации по прогонам передайте параметры и режим в run start');
  if(!valid)throw new Error('Сначала definition validate для текущей версии');
  if(!Array.isArray(spec.outputs)||!spec.outputs.length)throw new Error('Нужны outputs завершённых проверочных прогонов');
  const covered=new Set(),allFiles=new Set(previous.scope==='local/demo'?Object.keys(previous.files):[]);
  for(const output of spec.outputs){
   const card=require('../runtime/run-journal').operation(cwd,'next',{output});
   const dir=inside(cwd,`outputs/${output}/.run`),state=JSON.parse(fs.readFileSync(inside(dir,'state.json'),'utf8'));
   if(card.status!=='completed'||state.identity.process!==spec.process||!state.identity.definitionTest||!['local','demo'].includes(state.identity.mode))throw new Error('Требуется завершённый local/demo definitionTest текущего процесса');
   const resultName=spec.expect?.resultName??model.data.resultName;
   if(resultName!==undefined&&card.result!==resultName)throw new Error('Имя файла в прогоне '+output+' не совпало с ожиданием: '+resultName);
   const runFiles=Object.keys(state.identity.files).filter(file=>file!==state.identity.demoCase||state.identity.demoCaseIsDependency);
   for(const f of publicationFiles(cwd,spec.process,runFiles,state.identity.params,state.identity.overrides))allFiles.add(f);
   const rows=fs.readFileSync(inside(dir,'trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
   for(const e of rows)if(e.type==='branch_decision')covered.add(`${e.process}:${e.step}:${e.next}`);
  }
  const seen=new Set();
  function coverage(name){
   if(seen.has(name))return;seen.add(name);const m=validateDefinition(cwd,name);
   for(const step of m.steps){
    if(step.kind==='branch')for(const target of step.targets)if(!covered.has(`${name}:${step.name}:${target}`))throw new Error(`Не проверена ветка ${name}:${step.name} → ${target}`);
    if(step.kind==='process')coverage(step.ref);
   }
  }
  coverage(spec.process);
  if(previous.status==='published'){
   const missing=Object.keys(previous.files).find(file=>!allFiles.has(file));
   if(missing)throw new Error('Для области local/demo нужен проверочный прогон с зависимостью '+missing);
  }
  receipt={schemaVersion:2,process:spec.process,status:checkedPublish||previous.status==='published'?'published':'tested',scope:'local/demo',files:snapshot(cwd,[...allFiles])};
 }else{
  // Preserve the dependencies selected for a completed optional test when promoting its receipt.
  const promoteTest=operation==='publish'&&valid&&previous.status==='tested'&&!spec.params&&!spec.mode;
  const overrides=spec.params||{},params={...require('./process-dependencies').declaredParams(cwd,spec.process,model),...overrides};
  const selected=promoteTest?previous.files:snapshot(cwd,publicationFiles(cwd,spec.process,
   dependencies(cwd,spec.process,params,spec.mode==='demo'?'demo':'local',[],overrides),params,overrides));
  const covered=valid&&Object.entries(selected).every(([path,digest])=>previous.files[path]===digest);
  if(operation==='validate'&&valid&&previous.status!=='validated'&&!covered){
   return {process:spec.process,status:previous.status,scope:previous.scope,file,selectedFilesCovered:false};
  }
  const status=operation==='publish'?'published':covered?previous.status:'validated';
  const scope=covered && previous.scope ? previous.scope : 'definition';
  const files=Object.fromEntries(Object.entries({...(valid?previous.files:{}),...selected}).sort(([a],[b])=>a<b?-1:a>b?1:0));
  receipt={schemaVersion:2,process:spec.process,status,...(status==='validated'?{}:{scope}),files};
 }
 if(JSON.stringify(previous)!==JSON.stringify(receipt))atomic(file,receipt);
 return {process:spec.process,status:receipt.status,file,scope:receipt.scope||null};
}
module.exports={admitPublished,assertPublished,assertPublishedTree,lifecycle,current,validReceipt};
if(require.main===module){
 const [operation,...args]=process.argv.slice(2);
 try{
  const command=require('../../kit').commands.definition,usage='node tools/kit.js definition '+command.usage;
  if(!Object.hasOwn(command.operations,operation))throw new Error(usage);
  const {spec}=require('../core/cli-spec').readSpec(args,{usage,flags:{'--process':'process','--output':'outputs','--level':'level','--team':'team'},lists:['outputs']});
  const cwd=root();
  if(!['inspect','scaffold'].includes(operation)){
   const facts=require('./process-facts');
   facts.assertAccess(cwd,spec.process,spec.params);
   if(['publish','validate','test'].includes(operation)){
    const level=['master','team','my'][require('./process-model').owner(spec.process).level];
    if(facts.scopeFor(cwd).level!==level)throw new Error('Допуск может изменить владелец определения на уровне '+level+'. Передайте ему имя процесса '+spec.process+'.');
   }
  }
  console.log(JSON.stringify(lifecycle(cwd,operation,spec),null,2));
 }catch(error){if(operation==='publish'&&error.issues?.length){
   for(const issue of error.issues)console.error(`${issue.file}:${issue.line} ${issue.msg}`);
  }else console.error(operation==='inspect'?'Не удалось прочитать факты. Использование: node tools/kit.js definition inspect <spec.json>; нужны process и необязательные level/team.':error.message);process.exitCode=1;}
}
