'use strict';

const fs = require('node:fs');
const {isDeepStrictEqual} = require('node:util');
const {inside} = require('../core/safe-path');
const {validResultName, reservedRunResultName} = require('../core/paths');
const {validateValue} = require('../contracts/value-contract');
const {NAME, processModel} = require('./process-model');
const {hash} = require('../runtime/run-storage');
const {verifyAuthoringExpectations} = require('./authoring-expectations');

const string = {type:'string',minLength:1};
const strings = {type:'array',items:string};
const node = (required, properties) => ({
  type:'object', required:['name',...required], additionalProperties:false,
  properties:{__proto__:null,name:string,...properties}
});
const call = {artifact:string,next:string,params:{type:'object'}};
const schema = {
  type:'object', required:['resultName','dataFiles','steps'], additionalProperties:false,
  properties:{__proto__:null,resultName:string,dataFiles:strings,steps:{type:'array',minItems:1,items:{anyOf:[
    node(['action','artifact','next'],{action:string,...call}),
    node(['process','artifact','next'],{process:string,...call}),
    node(['decision','targets','default'],{decision:{enum:['code','model','user']},targets:strings,default:string})
  ]}}}
};

const file = name => `processes/${name}/authoring-plan.json`;
const pin = name => `.history/definition-plans/${name}.sha256`;

const encode = plan => JSON.stringify(plan,null,2)+'\n';

function read(cwd,name,marker) {
  const full=inside(cwd,file(name)), anchor=inside(cwd,pin(name));
  if(marker===undefined&&!fs.existsSync(anchor))return null;
  if(!fs.existsSync(full))throw new Error('Отсутствует зафиксированный план '+file(name));
  const bytes=fs.readFileSync(full);
  const digest=hash(bytes);
  if(marker!==digest||fs.existsSync(anchor)&&digest!==fs.readFileSync(anchor,'utf8').trim())throw new Error('Изменён зафиксированный план '+file(name));
  return validateValue(schema,JSON.parse(bytes));
}

function paramText(value) {
  return typeof value==='string'?value:JSON.stringify(value);
}

function build(name,plan,cwd) {
  validateValue(schema,plan);
  if(!validResultName(plan.resultName)||reservedRunResultName(plan.resultName)||/[\r\n]/.test(plan.resultName))throw new Error('Недопустимый resultName');
  const ids=new Set();
  for(const path of plan.dataFiles)if(!/^data\//.test(path)||/[\\:\0]/.test(path)||path.split('/').some(s=>!s||s==='.'||s==='..'))throw new Error('Нужны пути data/ внутри процесса');
  if(new Set(plan.dataFiles).size!==plan.dataFiles.length)throw new Error('Повтор dataFiles');
  for(const s of plan.steps) {
    for(const id of [s.name,s.action,s.process,s.artifact,s.next,s.default,...(s.targets||[])].filter(v=>v!==undefined)){
      if(!NAME.test(id))throw new Error(`Недопустимый идентификатор ${id}; нужны латинские буквы a-z, цифры и дефис`);
    }
    if(ids.has(s.name)||s.name==='end')throw new Error('Недопустимое или повторное имя шага '+s.name);
    ids.add(s.name);
    if(s.targets&&(!s.targets.includes(s.default)||new Set(s.targets).size!==s.targets.length))throw new Error('Неверные targets/default у '+s.name);
    for(const [key,value] of Object.entries(s.params||{})){
      if(!/^[A-Za-zА-Яа-яЁё][\wА-Яа-яЁё-]*$/.test(key)||/[`\r\n]/.test(paramText(value)))throw new Error('Параметр не представим в PROCESS.md: '+key);
      if(key==='inputText'&&(value==='{params.input}'||typeof value==='string'&&/^\{[a-z0-9-]+\}$/.test(value))&&(s.action==='edit-text'||s.process)){
        throw new Error(s.name+': inputText принимает буквальный текст. Передайте путь в '+(s.process?'input подпроцесса':'text экшена'));
      }
      if(s.action==='evaluate-data'&&key==='inputs'&&typeof value==='string'&&!/^\{params\.[^}]+\}$/.test(value))throw new Error(s.name+': inputs должен быть объектом с именованными файлами или ссылками на артефакты');
      if(s.action==='evaluate-data'&&['inputs','rulesFile','resultContract'].includes(key)){
        for(const v of typeof value==='object'&&value?Object.values(value):[value]){
          if(typeof v!=='string')continue;
          if(/^(data|rules|contracts)\//.test(v))throw new Error(s.name+': путь ресурса задаётся от корня RocKit: processes/'+name+'/'+v);
          const prefix='processes/'+name+'/';
          if(v.startsWith(prefix+'data/')&&!plan.dataFiles.includes(v.slice(prefix.length)))throw new Error('Вход шага отсутствует в dataFiles: '+v.slice(prefix.length));
        }
      }
    }
  }
  const actions=[...new Set(plan.steps.map(s=>s.action).filter(Boolean))];
  const processes=[...new Set(plan.steps.map(s=>s.process).filter(Boolean))];
  const rows=['---','name: '+name,'authoringPlan: '+hash(encode(plan)),'version: 1.0.0','area: процессы','status: действует','publication: required','title: '+name,'description: '+name,'example: '+name,'entry: '+plan.steps[0].name,'resultName: '+plan.resultName,'requires:',
    '  actions: ['+actions.join(', ')+']','  processes: ['+processes.join(', ')+']','  context: []','  config: []','---','','## Шаги'];
  for(const s of plan.steps){
    rows.push('','### '+s.name);
    if(s.decision){
      rows.push('- decision: '+s.decision,'- branch:');
      for(const target of s.targets)rows.push('  - '+(target===s.default?'иначе (default)':'вариант')+' → goto: '+target);
    }else{
      rows.push(s.process?'- процесс: '+s.process:'- действие: '+s.action);
      if(Object.keys(s.params||{}).length)rows.push('- параметры:');
      for(const [key,v] of Object.entries(s.params||{}))rows.push('  - `'+key+': '+paramText(v)+'`');
      rows.push('- артефакт: '+s.artifact,'- следующий: '+s.next);
    }
  }
  rows.push('','### end','','Выполни finish с именем из карточки Run.','');
  const text=rows.join('\n'),model=processModel(text);
  // A code decision gets its branchRule from the author along with the rule implementation.
  const errors=model.errors.filter(msg=>!msg.includes('для decision=code нужен branchRule'));
  if(errors.length)throw new Error(errors.join('; '));
  if(model.data.resultName!==plan.resultName)throw new Error('Имя результата не представимо в шапке определения');
  const {action,resultPorts}=require('./process-dependencies');
  const metadata=new Map();
  for(const s of plan.steps)if(s.action)metadata.set(s.name,action(cwd,s.action));
  require('./process-definition').checkArtifactFlow(model,metadata,s=>resultPorts(cwd,s.ref),msg=>{throw new Error(msg);});
  return text;
}

function verify(cwd,name,model,plan) {
  const {resultName,dataFiles,steps}=plan;
  verifyAuthoringExpectations(inside(cwd,'processes/'+name),model,{resultName,dataFiles});
  const actual=model.steps.filter(s=>s.kind);
  if(model.entry!==steps[0].name||actual.length!==steps.length)throw new Error('Вход или количество шагов расходятся с планом');
  for(const s of steps){
    const a=actual.find(item=>item.name===s.name);
    if(!a)throw new Error('Отсутствует шаг плана '+s.name);
    if(s.decision){
      if(a.kind!=='branch'||a.decision!==s.decision||a.defaultTarget!==s.default||!isDeepStrictEqual([...a.targets].sort(),[...s.targets].sort()))throw new Error('Развилка расходится с планом: '+s.name);
    }else{
      if(a.kind!==(s.process?'process':'action')||a.ref!==(s.process||s.action)||a.artifact!==s.artifact||a.next!==s.next)throw new Error('Маршрут расходится с планом: '+s.name);
      for(const [key,value] of Object.entries(s.params||{})){
        if(a.params[key]!==paramText(value))throw new Error('Привязка параметра расходится с планом: '+s.name+'.'+key);
      }
    }
  }
}

function verified(cwd,name,model) {
  const requirements=read(cwd,name,model.data.authoringPlan);
  if(requirements)verify(cwd,name,model,requirements);
  return requirements;
}

function checkParams(plan,step,actual,scope,artifacts) {
  const expected=plan.steps.find(s=>s.name===step.name);
  if(!expected)throw new Error('Шаг отсутствует в плане: '+step.name);
  const {bind}=require('./process-dependencies');
  for(const [key,v] of Object.entries(expected.params||{})){
    const value=bind(v,scope,artifacts);
    if(value===undefined||!isDeepStrictEqual(actual[key],value))throw new Error('Фактический параметр расходится с планом: '+step.name+'.'+key);
  }
  if(step.ref==='edit-text'&&expected.params?.text&&typeof actual.inputText==='string')throw new Error('inputText подменяет согласованный вход text шага '+step.name);
}

module.exports={file,pin,encode,read,build,verified,checkParams};
