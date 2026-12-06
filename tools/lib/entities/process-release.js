#!/usr/bin/env node
'use strict';
// Definition authoring and lifecycle. Does not execute a process or publish to Git.
const fs=require('node:fs'),path=require('node:path');
const {validateValue}=require('../contracts/value-contract');
const {inside}=require('../core/safe-path'),{root,validResultName,reservedRunResultName}=require('../core/paths');
const {validateDefinition}=require('./process-definition'),{dependencies}=require('./process-dependencies');
const {atomic,hash}=require('../runtime/run-storage');
const relevant=file=>/^(processes|actions|context)\//.test(file)&&!file.endsWith('/publication.json')&&!require('../config/process-settings').levelOf(file);
function publicationFiles(cwd,name,files,params={},overrides=params){
 const inputs=new Set(require('./process-dependencies').runtimeInputFiles(cwd,name,params,overrides));
 return files.filter(file=>file!==params.dataFile&&!inputs.has(file));
}
function snapshot(cwd,files){return Object.fromEntries([...new Set(files)].filter(relevant).sort().map(file=>[file,hash(fs.readFileSync(inside(cwd,file)))]));}
function validReceipt(receipt,process=receipt?.process){
 if(!receipt||receipt.schemaVersion!==1&&receipt.schemaVersion!==2||receipt.process!==process||!['validated','tested','published'].includes(receipt.status)||!receipt.files||Array.isArray(receipt.files)||!Object.hasOwn(receipt.files,`processes/${process}/PROCESS.md`))return false;
 if(receipt.schemaVersion===1){
  if(receipt.outputs!==undefined&&(!Array.isArray(receipt.outputs)||receipt.outputs.some(output=>typeof output!=='string'||!output)))return false;
  if(receipt.status!=='validated'&&(receipt.scope!=='local/demo'||!receipt.outputs?.length))return false;
 }else if(Object.keys(receipt).some(key=>!['schemaVersion','process','status','scope','files'].includes(key))||(receipt.status==='validated'?receipt.scope!==undefined:receipt.scope!=='local/demo'))return false;
 return Object.entries(receipt.files).every(([file,digest])=>relevant(file)&&/^[a-f0-9]{64}$/.test(digest));
}
function current(cwd,receipt,process=receipt?.process){
 try{
  if(!validReceipt(receipt,process))return false;
  return Object.entries(receipt.files).every(([file,digest])=>hash(fs.readFileSync(inside(cwd,file)))===digest);
 }catch(error){if(error.code==='ENOENT')return false;throw error;}
}
// Safe admission before deep validation or dependency hooks load definition JS.
function admitPublished(cwd,name,params={},overrides=params,stack=[]){
 const {NAME,processModel}=require('./process-model');
 if(!NAME.test(name||''))throw new Error('Неверный процесс');
 if(stack.includes(name)||stack.length>=require('../config/config').loadMaster(cwd).execution.maxProcessDepth)throw new Error('Цикл или глубина подпроцессов');
 const model=processModel(fs.readFileSync(inside(cwd,`processes/${name}/PROCESS.md`),'utf8'));
 if(model.data.publication!==undefined&&model.data.publication!=='required')throw new Error('publication: допускается только required; legacy нужно перевести через validate/test/publish');
 const file=inside(cwd,`processes/${name}/publication.json`);
 const receipt=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
 if(receipt?.status!=='published'||!current(cwd,receipt,name))throw new Error('Определение не опубликовано или изменилось после проверки: выполните definition validate/test/publish');
 function covered(file){if(receipt.files[file]!==hash(fs.readFileSync(inside(cwd,file))))throw new Error('Выбранная зависимость не проверена при публикации: '+file);}
 for(const file of require('./process-dependencies').definitionFiles(cwd,name,params,overrides))covered(file);
 const {childParams}=require('./process-dependencies'),values={...model.data.params,...params},declared=new Set(model.data.requires?.processes||[]);
 for(const step of model.steps.filter(s=>s.kind==='process')){declared.delete(step.ref);admitPublished(cwd,step.ref,childParams(cwd,model,step,values,{},overrides),overrides,[...stack,name]);}
 for(const ref of declared)admitPublished(cwd,ref,childParams(cwd,model,{ref,params:{}},values,{},overrides),overrides,[...stack,name]);
}
function assertPublished(cwd,name,files=[],params={},overrides=params){
 admitPublished(cwd,name,params,overrides);
 validateDefinition(cwd,name);
 const file=inside(cwd,`processes/${name}/publication.json`);
 const receipt=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
 if(receipt?.status!=='published'||receipt.process!==name||!current(cwd,receipt))throw new Error('Определение не опубликовано или изменилось после проверки: выполните definition validate/test/publish');
 for(const [file,digest]of Object.entries(snapshot(cwd,publicationFiles(cwd,name,files,params,overrides))))if(receipt.files[file]!==digest)throw new Error('Выбранная зависимость не проверена при публикации: '+file);
}
function assertPublishedTree(cwd,name,params,mode,overrides,files,options={}){
 admitPublished(cwd,name,params,overrides);
 const model=validateDefinition(cwd,name);
 assertPublished(cwd,name,files||dependencies(cwd,name,params,mode,[],overrides,options),params,overrides);
 const {childParams}=require('./process-dependencies');
 for(const step of model.steps.filter(s=>s.kind==='process'))assertPublishedTree(cwd,step.ref,childParams(cwd,model,step,params,{},overrides),mode,overrides,undefined,options);
}
const authoringExpectations={
 type:'object',
 properties:{
  __proto__:null,
  resultName:{type:'string',minLength:1},
  actions:{type:'array',items:{type:'string',minLength:1}},
  dataFiles:{type:'array',items:{type:'string',minLength:1}}
 },
 additionalProperties:false,
 anyOf:[{required:['resultName']},{required:['actions']},{required:['dataFiles']}]
};
function verifyAuthoringExpectations(dir,model,expect){
 try{validateValue(authoringExpectations,expect);}
 catch(error){throw new Error('Некорректный expect. '+error.message);}
 if(Object.hasOwn(expect,'actions')){
  const expected=[...expect.actions].sort();
  const actual=model.steps.filter(step=>step.kind==='action').map(step=>step.ref).sort();
  if(expected.length!==actual.length||expected.some((name,index)=>name!==actual[index])){
   throw new Error(`expect.actions: ожидались ${JSON.stringify(expected)}, в определении ${JSON.stringify(actual)}`);
  }
 }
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
function lifecycle(cwd,operation,spec){
 if(operation==='inspect')return require('./process-inspect').inspect(cwd,spec);
 if(operation==='scaffold')return require('./process-scaffold').scaffold(cwd,spec);
 const model=validateDefinition(cwd,spec.process),file=inside(cwd,`processes/${spec.process}/publication.json`);
 const previous=operation!=='validate'&&fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
 if(operation==='status')return {process:spec.process,status:current(cwd,previous,spec.process)?previous.status:'draft',policy:model.data.publication||'required',scope:previous?.scope||null};
 if(!['validate','test','publish'].includes(operation))throw new Error('Нужна операция scaffold/inspect/validate/test/publish/status');
 if(spec.expect!==undefined)verifyAuthoringExpectations(path.dirname(file),model,spec.expect);
 let receipt;
 if(operation==='validate'){
  const params={...require('./process-dependencies').declaredParams(cwd,spec.process,model),...spec.params};
  const files=publicationFiles(cwd,spec.process,dependencies(cwd,spec.process,params,spec.mode==='demo'?'demo':'local',[],spec.params||{}),params,spec.params||{});
  receipt={schemaVersion:2,process:spec.process,status:'validated',files:snapshot(cwd,files)};
 }else{
  if(previous?.process!==spec.process||!current(cwd,previous))throw new Error('Сначала definition validate для текущей версии');
  if(operation==='test'){
   if(!Array.isArray(spec.outputs)||!spec.outputs.length)throw new Error('Нужны outputs завершённых проверочных прогонов');
   const covered=new Set(),allFiles=new Set(Object.keys(previous.files));
   for(const output of spec.outputs){
    const card=require('../runtime/run-journal').operation(cwd,'next',{output});
    const dir=inside(cwd,`outputs/${output}/.run`),state=JSON.parse(fs.readFileSync(inside(dir,'state.json'),'utf8'));
    if(card.status!=='completed'||state.identity.process!==spec.process||!state.identity.definitionTest||!['local','demo'].includes(state.identity.mode))throw new Error('Требуется завершённый local/demo definitionTest текущего процесса');
    const runFiles=Object.keys(state.identity.files).filter(file=>file!==state.identity.demoCase);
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
   receipt={schemaVersion:2,process:spec.process,status:'tested',scope:'local/demo',files:snapshot(cwd,[...allFiles])};
  }else{
   if(previous.status!=='tested'&&previous.status!=='published')throw new Error('Сначала definition test с проверенными маршрутами');
   receipt={schemaVersion:2,process:spec.process,status:'published',scope:previous.scope,files:Object.fromEntries(Object.entries(previous.files).sort(([a],[b])=>a<b?-1:a>b?1:0))};
  }
 }
 atomic(file,receipt);
 return {process:spec.process,status:receipt.status,file,scope:receipt.scope||null};
}
module.exports={admitPublished,assertPublished,assertPublishedTree,lifecycle,current,validReceipt};
if(require.main===module){
 const [operation,...args]=process.argv.slice(2);
 try{
  const usage='node tools/kit.js definition '+require('../../kit').commands.definition.usage;
  const {spec}=require('../core/cli-spec').readSpec(args,{usage,flags:{'--process':'process','--output':'outputs','--level':'level','--team':'team'},lists:['outputs']});
  const cwd=root();
  if(!['inspect','scaffold'].includes(operation))require('./process-facts').assertAccess(cwd,spec.process,spec.params);
  console.log(JSON.stringify(lifecycle(cwd,operation,spec),null,2));
 }catch(error){console.error(operation==='inspect'?'Не удалось прочитать факты. Использование: node tools/kit.js definition inspect <spec.json>; нужны process и необязательные level/team.':error.message);process.exitCode=1;}
}
