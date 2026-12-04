'use strict';
const fs=require('node:fs');
const {inside}=require('../core/safe-path');
const {NAME,processModel}=require('../entities/process-model');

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
module.exports={route,validate,forChild,needsConnection,blocked,observation};
