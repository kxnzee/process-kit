'use strict';
const {action}=require('../entities/process-dependencies'),{validateByContractFile}=require('./value-contract');
function validateJsonResult(cwd,meta,port,value){
 const ref=meta.contracts[port];
 if(ref==='text')throw new Error('Для проверки нужен JSON-контракт результата');
 return validateByContractFile(cwd,`actions/${meta.name}/${ref}`,value);
}
function validateArtifact(cwd,actionName,port,extension,value,context={}){
 const meta=action(cwd,actionName),ref=meta.contracts[port];if(!ref)throw new Error('Необъявленный выход '+port);
 if(ref==='text'){if(!['md','txt'].includes(extension)||typeof value!=='string'||!value.trim())throw new Error('Нужен непустой текстовый результат');}
 else {if(extension!=='json')throw new Error('Контракт требует JSON');validateJsonResult(cwd,meta,port,value);}
 require('../actions/action-runtime').runtime(cwd,actionName,meta).validate?.({cwd,actionName,meta,params:{},inputs:{},...context,value});
}
module.exports={validateArtifact,validateJsonResult};
