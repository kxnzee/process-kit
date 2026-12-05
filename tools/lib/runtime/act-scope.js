'use strict';
const fs=require('node:fs');
const {createHash}=require('node:crypto');
const {inside}=require('../core/safe-path');
const {NAME,processModel}=require('../entities/process-model');
const accessFile='access.json';

function route(stack,step){
 return [...stack.map(frame=>frame.call),step].join('/');
}
function validate(cwd,model,paths){
 const {action}=require('../entities/process-dependencies');
 if(!Array.isArray(paths)||new Set(paths).size!==paths.length||
    paths.some(value=>typeof value!=='string'||value.split('/').some(name=>!NAME.test(name)))){
  throw new Error('authorizedActs: нужен список уникальных путей к шагам act');
 }
 for(const path of paths){
  const steps=path.split('/'),last=steps.pop();
  let current=model;
  for(const name of steps){
   const call=current.steps.find(step=>step.name===name&&step.kind==='process');
   if(!call)throw new Error('authorizedActs: не найден вызов подпроцесса в '+path);
   current=processModel(fs.readFileSync(inside(cwd,`processes/${call.ref}/PROCESS.md`),'utf8'));
  }
  const step=current.steps.find(step=>step.name===last&&step.kind==='action');
  if(!step||action(cwd,step.ref).kind!=='act')throw new Error('authorizedActs: путь должен вести к act: '+path);
 }
}
function forChild(paths,call){
 const prefix=call+'/';
 return paths?.filter(path=>path.startsWith(prefix)).map(path=>path.slice(prefix.length));
}
function needsConnection(kind,step,paths){
 return kind!=='transform'&&(kind!=='act'||paths===undefined||paths.includes(step));
}
function blocked(path){
 return {code:'act-outside-request',route:path};
}
function accessRequest(runId,{id,slot,mcpService,mcpServer,mcpSource,adapterFile,settings}){
 return createHash('sha256').update(JSON.stringify([
  runId,id,slot,mcpService,mcpServer,mcpSource,adapterFile,settings?.baseUrl
 ])).digest('hex');
}
function checkAccess(dir,identity,route,connections){
 const read=identity.actAccess?.filter(binding=>binding.route===route);
 // Direct adapters resolve and verify their server at the executor. A step
 // with a planned binding still requires matching evidence for this Run.
 if(!connections.length&&!read?.length)return null;
 const requests=new Set(connections.map(connection=>accessRequest(identity.runId,connection)));
 if(!requests.size||read?.length!==requests.size||read.some(binding=>!binding.server||!requests.has(binding.requestId))){
  return {code:'act-access-unavailable',route,message:'Для записи нет проверяемой привязки текущего шага. Проверьте подключение в плане запуска.'};
 }
 let record;
 try{
  const file=inside(dir,accessFile);
  if(fs.statSync(file,{throwIfNoEntry:false})?.isFile())record=JSON.parse(fs.readFileSync(file,'utf8'));
 }catch{ /* Missing or unreadable local evidence requires a fresh identity read. */ }
 if(record?.schemaVersion===1&&record.runId===identity.runId&&Array.isArray(record.bindings)&&
    read.every(binding=>record.bindings.some(entry=>entry?.requestId===binding.requestId&&
       typeof entry.identity==='string'&&entry.identity.trim()&&entry.identity.length<=128&&!/[\r\n]/.test(entry.identity)))){
  return null;
 }
 return {code:'act-access-required',route,message:'Выполните чтение идентичности и сохраните подтверждение привязки этого запуска в .run/access.json.',
  access:{file:'.run/'+accessFile,runId:identity.runId,read}};
}
function observation(request,effect,outcome){
 // This is the agent's record of a provider response, not an independently verified receipt.
 const reference=effect?.reference;
 if(effect?.source!=='agent-observed'||effect.requestId!==request.id||effect.outcome!==outcome||
    typeof reference!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(reference)||
    !(effect.evidence==='read-back'||outcome==='not-applied'&&effect.evidence==='provider-rejection')){
  throw Object.assign(new Error('Нужно однозначное наблюдение по текущей попытке; при неизвестном исходе повтор запрещён'),{recovery:{code:'act-effect-unconfirmed'}});
 }
 return {verification:'agent-observed',requestId:request.id,outcome,evidence:effect.evidence,reference};
}
module.exports={route,validate,forChild,needsConnection,blocked,accessFile,accessRequest,checkAccess,observation};
