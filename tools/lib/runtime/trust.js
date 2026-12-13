'use strict';
// Request binding for dialogue and MCP observations, and receipt verification for embedded callers.
const {hash}=require('./run-storage');
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
function request(state,output,purpose,details={}){
 if(typeof state.identity.runId!=='string'||!state.identity.runId)throw new Error('Нет уникального runId: для защищённой операции нужен новый запуск');
 const body={version:1,purpose,run:output,runId:state.identity.runId,rootProcess:state.identity.process,mode:state.identity.mode,definitionTest:state.identity.definitionTest===true,process:state.cursorProcess,callStack:state.stack.map(frame=>({process:frame.process,call:frame.call})),revision:state.revision,snapshotHash:hash(JSON.stringify(canonical(state.identity.files))),artifactHashes:state.artifactHashes,...details};
 return {...body,id:hash(JSON.stringify(canonical(body)))};
}
function verify(environment,kind,challenge,receipt,outcome){
 const method=kind==='approval'?'verifyApproval':'verifyEffect';
 if(typeof environment[method]!=='function')throw new Error(`Нет доверенного канала ${method}; операция заблокирована`);
 if(!receipt||receipt.source!=='adapter'||receipt.requestId!==challenge.id||!Object.hasOwn(receipt,'proof'))throw new Error('Заявление агента не является проверенным подтверждением: нужен adapter receipt для текущего requestId');
 let result;
 try{result=environment[method]({request:structuredClone(challenge),proof:structuredClone(receipt.proof)});}catch{throw new Error('Доверенная интеграция не подтвердила требуемый исход для текущего запроса');}
 if(result&&typeof result.then==='function')Promise.resolve(result).catch(()=>{});
 if(!result||typeof result.then==='function'||result.requestId!==challenge.id||result.outcome!==outcome||typeof result.authority!=='string'||!result.authority.trim()||typeof result.reference!=='string'||!result.reference.trim())throw new Error('Доверенная интеграция не подтвердила требуемый исход для текущего запроса');
 const negative=kind==='effect'&&outcome==='not-applied';
 if(negative&&(!challenge.operationId||result.operationId!==challenge.operationId))throw new Error('Ответ адаптера не подтвердил operationId текущей попытки');
 return {verification:'adapter-verified',requestId:challenge.id,outcome,authority:result.authority,reference:journalReference(result.reference.trim()),receiptHash:hash(JSON.stringify(canonical(receipt.proof))),...(negative?{operationId:challenge.operationId}:{})};
}
function conversationApproval(challenge,approval){
 if(approval?.source!=='conversation'||approval.requestId!==challenge.id||approval.outcome!=='approved')
  throw new Error('Для записи нужно явное согласие из диалога на текущий approvalRequest');
 return {verification:'conversation-recorded',requestId:challenge.id,outcome:'approved'};
}
// A retry changes the journal revision, but keeps the same logical write and inputs.
function operationId(challenge,index){
 const {id,revision,...scope}=challenge;
 return hash(JSON.stringify(canonical({scope,index})));
}
function normalizeReference(value){
 if(typeof value!=='string'||!value.trim()||/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value))
  throw new Error('Нужен номер записи или ссылка на подтверждение');
 return value.trim();
}
// Keep short provider IDs readable. A shared link can carry credentials, even in its path.
const shortId=/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,255}$/u;
function journalReference(reference){
 return shortId.test(reference)?reference:'sha256:'+hash(reference);
}
function markdownLiteral(value){
 return value.replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,' ').replace(/[\\`*_{}\[\]()<>#!|~]/g,'\\$&');
}
// The visible question links to the existing run summary. The link title binds the
// client transcript to the request without asking the person to repeat a machine ID.
function dialogueQuestion(request,decision,reference){
 const folder='outputs/'+encodeURIComponent(request.run)+'/';
 const runLink='[этом запуске](<'+folder+'итог.md> "'+request.id+'")';
 let scope=(request.description?markdownLiteral(request.description):'действие')+' в '+runLink;
 if(request.inputFiles?.length){
  const links=request.inputFiles.map(file=>'['+markdownLiteral(file)+'](<'+folder+'.run/'+encodeURIComponent(file)+'>)');
  scope+=' (сохранённые условия: '+links.join(', ')+')';
 }
 if(reference!==undefined && shortId.test(normalizeReference(reference))){
  const literal=markdownLiteral(reference.trim());
  if(decision==='applied')return 'Вы проверили результат ('+scope+') и видите запись '+literal+'?';
  if(decision==='not-applied')return 'Вы проверили результат ('+scope+') и получили окончательный отказ '+literal+'?';
 }
 switch(decision){
  case 'retry':return 'Повторить '+scope+'?';
  case 'applied':return 'Если вы видите результат ('+scope+'), пришлите идентификатор созданной записи.';
  case 'not-applied':return 'Если вы проверили окончательный отказ ('+scope+'), пришлите идентификатор отказа.';
  default:throw new Error('Неизвестный вопрос об операции');
 }
}
function userReply(environment,request,decision,reference){
 const question=dialogueQuestion(request,decision);
 const confirmation=reference!==undefined && shortId.test(reference)?dialogueQuestion(request,decision,reference):undefined;
 const uuid=environment.confirmUserReply?.({question,confirmation,decision,reference});
 if(typeof uuid!=='string'||!uuid.trim())throw new Error('Нужен ответ человека на вопрос текущей карточки в журнале GigaCode');
 return uuid;
}
function observedEffect(environment,challenge,effect,outcome){
 if(!['mcp','user'].includes(effect?.source)||effect.requestId!==challenge.id||effect.outcome!==outcome)
  throw new Error('Нужен фактический исход '+outcome+' для текущей попытки и идентификатор подтверждающей записи или ответа');
 const reference=normalizeReference(effect.reference);
 if(effect.source==='user'){
  const userTurnUuid=userReply(environment,challenge,outcome,reference);
  return {verification:'user-reported',requestId:challenge.id,outcome,reference:journalReference(reference),userTurnUuid};
 }
 if(outcome!=='applied')throw new Error('Для not-applied нужно подтверждение человека или проверенный ответ адаптера с operationId');
 return {verification:'agent-observed',requestId:challenge.id,outcome,reference:journalReference(reference)};
}
module.exports={request,verify,conversationApproval,observedEffect,operationId,userReply,dialogueQuestion};
