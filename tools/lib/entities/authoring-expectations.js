'use strict';
const fs=require('node:fs'),path=require('node:path');
const {inside}=require('../core/safe-path');
const {validResultName,reservedRunResultName}=require('../core/paths');
const {validateValue}=require('../contracts/value-contract');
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
module.exports={verifyAuthoringExpectations};
