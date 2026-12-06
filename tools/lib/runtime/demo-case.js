'use strict';
const fs=require('node:fs');
const {inside}=require('../core/safe-path');
const {NAME,processModel}=require('../entities/process-model');

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function error(code,message,details={}){
 return Object.assign(new Error(message),{recovery:{code,...details}});
}
function read(cwd,process,file,unchanged){
 const owner=`processes/${process}/demo/`;
 if(typeof file!=='string'||!file.startsWith(owner)||!/^[a-z0-9][a-z0-9-]*\.json$/.test(file.slice(owner.length)))throw error('demo-case-invalid','demoCase должен указывать на JSON в папке demo своего процесса');
 let bytes;
 try{
  const full=inside(cwd,file);
  if(!fs.statSync(full,{throwIfNoEntry:false})?.isFile())throw new Error('Нужен файл');
  bytes=fs.readFileSync(full);
 }catch{
  if(unchanged)throw error('demo-case-changed','Сценарий demo недоступен после запуска');
  throw error('demo-case-invalid','Не удалось прочитать файл сценария demo');
 }
 if(unchanged&&!unchanged(bytes))throw error('demo-case-changed','Сценарий demo изменился после запуска');
 let value;
 try{value=JSON.parse(bytes.toString('utf8'));}
 catch{throw error('demo-case-invalid','Не удалось разобрать JSON сценария demo');}
 if(!object(value)||Object.keys(value).length!==1||!object(value.effects)||!Object.keys(value.effects).length)throw error('demo-case-invalid','Нужен непустой объект effects');
 const {effects}=value;
 for(const [route,attempts] of Object.entries(effects)){
  if(route.split('/').some(name=>!NAME.test(name))||!Array.isArray(attempts)||!attempts.length)throw error('demo-case-invalid','Нужны путь к шагу и непустой список ответов demo');
  for(const [index,attempt] of attempts.entries()){
   if(!object(attempt)||Object.keys(attempt).some(key=>!['outcome','params','content'].includes(key)))throw error('demo-case-invalid','Ответ demo допускает поля outcome, params и content');
   const {outcome}=attempt;
   if(!['applied','not-applied','unknown'].includes(outcome))throw error('demo-case-invalid','Исход demo должен быть applied, not-applied или unknown');
   if(Object.hasOwn(attempt,'params')&&!object(attempt.params))throw error('demo-case-invalid','Ожидаемые параметры действия должны быть объектом');
   if(Object.hasOwn(attempt,'content')!==(outcome==='applied'))throw error('demo-case-invalid','Content обязателен только для applied');
   if(index<attempts.length-1&&outcome!=='not-applied')throw error('demo-case-invalid','Следующий ответ допустим только после not-applied');
  }
 }
 return effects;
}
// A fixture addresses step names in the root process and in its callees.
function checkRoutes(cwd,model,effects){
 for(const route of Object.keys(effects)){
  const parts=route.split('/');
  let current=model;
  for(const [index,name] of parts.entries()){
   const step=current.steps.find(item=>item.name===name);
   if(index===parts.length-1){
    if(step?.kind==='action'&&require('../entities/process-dependencies').action(cwd,step.ref).kind==='act')break;
   }else if(step?.kind==='process'){
    current=processModel(fs.readFileSync(inside(cwd,`processes/${step.ref}/PROCESS.md`),'utf8'));
    continue;
   }
   const choices=current.steps.filter(item=>item.kind==='process'||item.kind==='action'&&require('../entities/process-dependencies').action(cwd,item.ref).kind==='act');
   throw error('demo-case-invalid',`В effects указан путь ${route}. Шаги процесса ${current.data.name} для effects: ${choices.map(item=>item.name).join(', ')||'нет'}`,{route});
  }
 }
}
function matches(expected,actual){
 if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((item,index)=>matches(item,actual[index]));
 if(object(expected))return object(actual)&&Object.entries(expected).every(([key,value])=>Object.hasOwn(actual,key)&&matches(value,actual[key]));
 return expected===actual;
}
module.exports={read,checkRoutes,matches,error};
