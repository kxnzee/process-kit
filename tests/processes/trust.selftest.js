'use strict';
const ctx=require('../fixture')(),{fs,path,assert,tmp,write,check}=ctx;
const journal=require('../../tools/lib/runtime/run-journal'),trusted=require('../trusted-integration');
const state=output=>JSON.parse(fs.readFileSync(path.join(tmp,'outputs',output,'.run/state.json'),'utf8'));
const trace=output=>fs.readFileSync(path.join(tmp,'outputs',output,'.run/trace.jsonl'),'utf8');
function gate(name,mode,defaultTarget='end'){
 const original=fs.readFileSync(path.join(tmp,'processes/example/PROCESS.md'),'utf8');
 const text=original.replace('name: example','name: '+name).replace('processes: []','processes: [example]').replace('следующий: draft','следующий: gate').replace('### draft',`### gate\n- decision: ${mode}\n- branch:\n  - когда: продолжить → goto: draft\n  - когда: подпроцесс → goto: nested\n  - иначе (default): goto: ${defaultTarget}\n\n### nested\n- процесс: example\n- артефакт: child\n- следующий: end\n\n### draft`);
 write(`processes/${name}/PROCESS.md`,text);
 const {output}=journal.start(tmp,{process:name,mode:'local',definitionTest:true,inputText:'12 задач.',params:{to:'User',subject:'Status'}});
 const begun=journal.operation(tmp,'begin',{output,step:'edit'});journal.operation(tmp,'save',{...begun.save,content:'12 задач.'});return output;
}
function setupAct(){
 fs.cpSync(path.join(tmp,'actions/example'),path.join(tmp,'actions/my-write'),{recursive:true});
 const file=path.join(tmp,'actions/my-write/ACTION.md');fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('name: example','name: my-write').replace('kind: transform','kind: act').replace('adapter: none','adapter: example'));
 write('processes/my-write/PROCESS.md','---\nname: my-write\nversion: 1.0.0\narea: test\nstatus: действует\npublication: required\ndescription: External operation test\nexample: test\nentry: write\nparams:\n  text: receipt\n  rule: default\n---\n## Шаги\n### write\n- действие: my-write\n- артефакт: receipt\n- следующий: end\n');
 require('../fixture').seedPublication(tmp,'my-write');
 return ()=>journal.start(tmp,{process:'my-write',mode:'live'}).output;
}
try{
 check('begin, enter, execute and finish cannot implicitly select a branch',()=>{
  const output=gate('my-gate','model'),before=state(output),log=trace(output);
  for(const [command,spec]of [['begin',{step:'draft'}],['enter',{step:'nested'}],['finish',{resultName:'result.md'}]])assert.throws(()=>journal.operation(tmp,command,{output,...spec,decision:'Пропустить choose'}),/run choose/);
  assert.throws(()=>journal.execute(tmp,{output,step:'draft',decision:'Пропустить choose'}),/run choose/);
  assert.deepEqual(state(output),before);assert.equal(trace(output),log);
  journal.operation(tmp,'choose',{output,step:'gate',target:'draft',decision:'Явный выбор'});
  assert.equal(state(output).pending,null);assert.equal(state(output).next_step,'draft');
  const begun=journal.operation(tmp,'begin',{output,step:'draft'});assert.equal(begun.pending.step,'draft');
 });
 check('optional verified receipts bind the current user decision',()=>{
  const output=gate('my-user','user'),host=trusted(),card=journal.operation(tmp,'next',{output}),request=card.approvalRequests.find(r=>r.target==='draft'),before=state(output),log=trace(output);
  assert.equal(card.requiresApproval,false);assert.equal(card.verificationAvailable,false);assert.equal(card.stepStatus,'pending');
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Да',confirmed:true}),/confirmed/);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Да',approval:host.receipt(request)}),/Нет доверенного канала/);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Да',approval:{source:'agent-reported',requestId:request.id,proof:'yes'}},host.environment),/Заявление агента/);
  const forged=host.receipt(request);forged.proof.signature='00'.repeat(32);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Да',approval:forged},host.environment),/не подтвердила/);
  const wrong=host.receipt(card.approvalRequests.find(r=>r.target==='nested'));
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Да',approval:wrong},host.environment),/requestId/);
  assert.deepEqual(state(output),before);assert.equal(trace(output),log);
  const receipt=host.receipt(request);journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Подтверждено внешним тестовым хостом',approval:receipt},host.environment);
  const event=trace(output).trim().split('\n').map(JSON.parse).find(e=>e.type==='branch_decision');assert.equal(event.approval.verification,'adapter-verified');assert.equal(event.approval.requestId,request.id);
  assert.ok(!trace(output).includes(receipt.proof.signature));assert.equal(state(output).pending,null);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Повтор',approval:receipt},host.environment),/текущую развилку/);
 });
 check('a user choice needs an explicit recorded decision even for an active default',()=>{
  const output=gate('my-active-default','user','draft'),card=journal.operation(tmp,'next',{output}),before=state(output);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'draft'}),/нет decision/);
  assert.deepEqual(state(output),before);
 });
 check('user continuation works without a host and records its actual assurance',()=>{
  const output=gate('my-conversation','user'),card=journal.operation(tmp,'next',{output});
  assert.equal(card.requiresApproval,false);assert.equal(card.verificationAvailable,false);assert.equal(card.stepStatus,'pending');
  journal.operation(tmp,'choose',{...card.spec,target:'draft',decision:'Человек ответил: продолжить подготовку письма'});
  assert.equal(state(output).next_step,'draft');
  const event=trace(output).trim().split('\n').map(JSON.parse).find(e=>e.type==='branch_decision');
  assert.equal(event.approval.verification,'conversation-recorded');assert.match(event.reason,/Человек ответил/);
  assert.equal(event.approval.authority,undefined);
 });
 check('a safe user default is recorded without claiming verified consent',()=>{
  const output=gate('my-stop','user');journal.operation(tmp,'choose',{output,step:'gate',target:'end',decision:'Нет проверенного разрешения на продолжение'});
  const event=trace(output).trim().split('\n').map(JSON.parse).find(e=>e.type==='branch_decision');assert.equal(event.approval.verification,'not-requested');
  assert.equal(journal.operation(tmp,'finish',{output,resultName:'summary.md'}).status,'completed');
 });
 check('independent workspaces cannot reuse a receipt even with identical output and inputs',()=>{
  const output=gate('my-isolated','user'),host=trusted(),first=journal.operation(tmp,'next',{output}),other=require('../fixture')({copy:false});
  try{
   require('../fixture').copyProject(tmp,other.tmp);
   const original=state(output),second=journal.start(other.tmp,{process:'my-isolated',mode:'local',date:original.identity.date,definitionTest:true,inputText:'12 задач.',params:{to:'User',subject:'Status'}});
   assert.equal(second.output,output);
   const begun=journal.operation(other.tmp,'begin',{output,step:'edit'});journal.operation(other.tmp,'save',{...begun.save,content:'12 задач.'});
   const card=journal.operation(other.tmp,'next',{output}),a=first.approvalRequests.find(r=>r.target==='draft'),b=card.approvalRequests.find(r=>r.target==='draft');
   assert.notEqual(a.runId,b.runId);assert.notEqual(a.id,b.id);assert.deepEqual(a.params,b.params);
   const before=fs.readFileSync(path.join(other.tmp,'outputs',output,'.run/state.json'),'utf8');
   assert.throws(()=>journal.operation(other.tmp,'choose',{...card.spec,target:'draft',decision:'Чужое согласие',approval:host.receipt(a)},host.environment),/requestId/);
   assert.equal(fs.readFileSync(path.join(other.tmp,'outputs',output,'.run/state.json'),'utf8'),before);
  }finally{other.close();}
 });
 check('a child user end resumes its parent after an explicit conversational decision',()=>{
  gate('my-child','user');
  const original=fs.readFileSync(path.join(tmp,'processes/example/PROCESS.md'),'utf8');
  write('processes/my-parent/PROCESS.md',original.replace('name: example','name: my-parent').replace('processes: []','processes: [my-child]').replace('entry: edit','entry: child').replace('### edit','### child\n- процесс: my-child\n- артефакт: child-result\n- следующий: edit\n\n### edit'));
  const {output}=journal.start(tmp,{process:'my-parent',mode:'local',definitionTest:true,inputText:'12 задач.',params:{to:'User',subject:'Status'}});
  journal.operation(tmp,'enter',{output,step:'child'});
  const begun=journal.operation(tmp,'begin',{output,step:'edit'});journal.operation(tmp,'save',{...begun.save,content:'12 задач.'});
  const host=trusted(),card=journal.operation(tmp,'next',{output}),request=card.approvalRequests.find(r=>r.target==='end'),before=state(output),log=trace(output);
  assert.ok(request);assert.equal(request.rootProcess,'my-parent');assert.equal(request.callStack.length,1);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:'end'}),/нет decision/);
  assert.throws(()=>journal.operation(tmp,'leave',{output}),/run choose/);
  assert.deepEqual(state(output),before);assert.equal(trace(output),log);
  journal.operation(tmp,'choose',{...card.spec,target:'end',decision:'Человек завершил сверку в диалоге'});
  const event=trace(output).trim().split('\n').map(JSON.parse).find(e=>e.type==='branch_decision');assert.equal(event.approval.verification,'conversation-recorded');
  journal.operation(tmp,'leave',{output});assert.equal(journal.operation(tmp,'next',{output}).spec.step,'edit');
 });
 check('verifier errors do not disclose proof or change the checkpoint',()=>{
  const output=gate('my-host-error','user'),card=journal.operation(tmp,'next',{output}),host=trusted(),request=card.approvalRequests[0],before=state(output),log=trace(output);
  assert.throws(()=>journal.operation(tmp,'choose',{...card.spec,target:request.target,decision:'Проверить',approval:host.receipt(request)},{verifyApproval(){throw new Error('private-proof');}}),error=>!error.message.includes('private-proof')&&/не подтвердила/.test(error.message));
  assert.deepEqual(state(output),before);assert.equal(trace(output),log);
 });
 const create=setupAct();
 check('effect confirmation reads the latest authored turn of the active client session',()=>{
  const {confirmedReply}=require('../../tools/lib/integrations/gigacode-turn');
  const session='retry-confirmation',runtime=path.join(tmp,'client-runtime'),cwd=fs.realpathSync(tmp);
  const slug=(process.platform==='win32'?cwd.toLowerCase():cwd).replace(/[^a-zA-Z0-9]/g,'-');
  const chats=path.join(runtime,'projects',slug,'chats');
  fs.mkdirSync(chats,{recursive:true});
  const file=path.join(chats,session+'.jsonl'),reply='Номер: DEMO-12';
  const trust=require('../../tools/lib/runtime/trust'),request={id:'fixture-request',run:'fixture-run'};
  const decision={question:trust.dialogueQuestion(request,'applied'),decision:'applied',reference:'DEMO-12'};
  const prompt={type:'assistant',sessionId:session,uuid:'assistant-question',message:{role:'model',parts:[{text:decision.question}]}};
  const row={sessionId:session,type:'user',uuid:'client-turn',parentUuid:prompt.uuid,message:{role:'user',parts:[{text:reply}]}};
  const saved={GIGACODE_RUNTIME_DIR:process.env.GIGACODE_RUNTIME_DIR,QWEN_CODE_SESSION_ID:process.env.QWEN_CODE_SESSION_ID};
  try{
   process.env.GIGACODE_RUNTIME_DIR=runtime;process.env.QWEN_CODE_SESSION_ID=session;
   fs.writeFileSync(file,JSON.stringify(prompt)+'\n'+JSON.stringify(row)+'\n');
   assert.equal(confirmedReply(cwd,decision),null);
   fs.appendFileSync(file,JSON.stringify({...row,provenance:'real_user'})+'\n');
   assert.equal(confirmedReply(cwd,decision),row.uuid);
   assert.equal(confirmedReply(cwd,{...decision,question:trust.dialogueQuestion({...request,id:'other'},'applied')}),null);
   assert.equal(confirmedReply(cwd,{...decision,reference:'DEMO-21'}),null);
   fs.appendFileSync(file,JSON.stringify({...row,uuid:'refused',provenance:'real_user',message:{role:'user',parts:[{text:'Номер отказа: DEMO-12'}]}})+'\n');
   assert.equal(confirmedReply(cwd,decision),null);
   const confirmation=trust.dialogueQuestion(request,'applied',decision.reference);
   const ask={...prompt,uuid:'confirm-known',message:{role:'model',parts:[{text:confirmation}]}};
   const yes={...row,uuid:'answer-known',parentUuid:ask.uuid,provenance:'real_user',message:{role:'user',parts:[{text:'Да.'}]}};
   fs.appendFileSync(file,JSON.stringify(ask)+'\n'+JSON.stringify(yes)+'\n');
   assert.equal(confirmedReply(cwd,{...decision,confirmation}),yes.uuid);
   const ambiguous={...ask,uuid:'two-questions',message:{role:'model',parts:[{text:'Продолжить обсуждение? '+confirmation}]}};
   fs.appendFileSync(file,JSON.stringify(ambiguous)+'\n'+JSON.stringify({...yes,parentUuid:ambiguous.uuid})+'\n');
   assert.equal(confirmedReply(cwd,{...decision,confirmation}),null);
   assert.equal(confirmedReply(cwd,{decision:'retry',question:trust.dialogueQuestion(request,'retry')}),null);
   fs.appendFileSync(file,JSON.stringify({type:'system',data:'x'.repeat(2*1024*1024)})+'\n');
   assert.equal(require('../../tools/lib/integrations/gigacode-turn').latestUserTurn(cwd),null);
   fs.appendFileSync(file,JSON.stringify(ask)+'\n'+JSON.stringify(yes)+'\n');
   assert.equal(confirmedReply(cwd,{...decision,confirmation}),yes.uuid);
   fs.appendFileSync(file,JSON.stringify({...row,provenance:'real_user',uuid:'new-turn',message:{role:'user',parts:[{text:'Стоп'}]}})+'\n');
   assert.equal(confirmedReply(cwd,decision),null);
  }finally{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 });
 check('dialogue consent permits one verified retry within its original deadline',()=>{
  let reply,uuid,turn='original-turn';
  const output=create(),host=trusted(),environment={conversationActs:true,...host.environment,currentUserTurn:()=>turn,confirmUserReply:({question})=>question===reply?uuid:null};
  const run=(command,spec={})=>journal.operation(tmp,command,{output,...spec},environment);
  const first=run('next'),approval={source:'conversation',requestId:first.approvalRequest.id,outcome:'approved'};
  const begun=run('begin',{...first.spec,approval}),pending=run('recover');
  const known=run('next',{effectReference:' CAL-23 '});
  assert.deepEqual(known.userEffectQuestions,run('next',{effectReference:'CAL-23'}).userEffectQuestions);
  assert.equal(known.effectRequest.id,pending.effectRequest.id);
  assert.notEqual(known.userEffectQuestions.applied,pending.userEffectQuestions.applied);
  const effect={source:'user',requestId:pending.effectRequest.id,outcome:'not-applied',reference:'fixture-final-rejection',receipt:host.receipt(pending.effectRequest,'not-applied')};
  assert.equal(pending.operation,'reconcile');
  assert.equal(pending.effectRequest.operationId,begun.pending.operationId);
  for(const command of ['retry','fail']){
   assert.throws(()=>run(command,{...pending.spec,effect:{...effect,source:'mcp'}}),/not-applied/);
   assert.throws(()=>run(command,{...pending.spec,effect}),/ответ человека/);
  }
  assert.equal(run('recover').attemptId,begun.pending.id);
  assert.throws(()=>run('retry',{...pending.spec,effect:{...effect,receipt:undefined}}),/adapter receipt/);
  run('retry',{...pending.spec,effect:effect.receipt});
  const retry=run('recover');
  assert.equal(retry.spec.approval.originalRequestId,approval.requestId);
  assert.throws(()=>run('begin',{...retry.spec,output:create()}),/Сохранённое согласие/);
  const clock=Date.now;
  try{
   Date.now=()=>begun.pending.approval.expiresAt;
   assert.ok(run('next').userApprovalQuestion);
   assert.throws(()=>run('begin',retry.spec),/Сохранённое согласие/);
   assert.throws(()=>run('begin',{...retry.spec,approval:{...approval,requestId:retry.approvalRequest.id}}),/ответ человека/);
  }finally{Date.now=clock;}
  const changedTurn={...environment,currentUserTurn:()=>'later-turn'};
  assert.throws(()=>journal.operation(tmp,'begin',retry.spec,changedTurn),/Сохранённое согласие/);
  const again=run('begin',retry.spec),result=run('next');
  assert.equal(again.pending.operationId,begun.pending.operationId);
  assert.notEqual(again.pending.id,begun.pending.id);
  assert.throws(()=>run('retry',{...result.spec,effect:host.receipt({...result.effectRequest,operationId:'different'},'not-applied')}),/operationId/);
  reply=result.userEffectQuestions['not-applied'];
  turn=uuid='user-effect-turn';
  run('retry',{...result.spec,effect:{...effect,requestId:result.effectRequest.id,receipt:host.receipt(result.effectRequest,'not-applied')}});
  const fresh=run('recover');
  assert.equal(fresh.spec.approval,undefined);
  const renewed={...fresh.spec,approval:{...approval,requestId:fresh.approvalRequest.id}};
  assert.throws(()=>run('begin',renewed),/ответ человека/);
  reply=fresh.userApprovalQuestion;turn=uuid='user-approval-turn';
  const last=run('begin',renewed),final=run('next');
  assert.equal(last.pending.approval.userTurnUuid,uuid);
  assert.equal(last.pending.approval.remainingRetries,0);
  const sharedLink='https://records.example.invalid/12?key=fixture-only';
  run('save',{...last.save,content:{text:'receipt'},effect:{source:'mcp',requestId:final.effectRequest.id,outcome:'applied',reference:sharedLink}});
  assert.equal(run('finish',{resultName:'receipt.json'}).status,'completed');
  const evidence=trace(output).trim().split('\n').map(JSON.parse).filter(event=>event.effect);
  assert.deepEqual(evidence.map(event=>event.effect.verification),['adapter-verified','user-reported','agent-observed']);
  assert.equal(evidence[0].type,'step_retry_authorized');
  assert.equal(evidence[1].effect.userTurnUuid,'user-effect-turn');
  assert.equal(evidence[0].effect.operationId,begun.pending.operationId);
  assert.equal(evidence[2].effect.reference,'sha256:'+require('node:crypto').createHash('sha256').update(sharedLink).digest('hex'));
  assert.ok(!trace(output).includes('fixture-only'));
 });
 check('external begin needs trusted approval bound to this run and exact payload',()=>{
  const output=create(),host=trusted(),card=journal.operation(tmp,'next',{output}),before=state(output);
  assert.equal(card.operation,'approval-required');assert.equal(card.verificationAvailable,false);
  assert.throws(()=>journal.operation(tmp,'begin',card.spec),/Нет доверенного канала/);
  assert.throws(()=>journal.operation(tmp,'begin',{...card.spec,approval:{source:'agent',reference:'approved'}},host.environment),/Заявление агента/);
  const other=create(),otherCard=journal.operation(tmp,'next',{output:other});
  assert.throws(()=>journal.operation(tmp,'begin',{...card.spec,approval:host.receipt(otherCard.approvalRequest)},host.environment),/requestId/);
  const altered=require('../../tools/lib/runtime/trust').request(state(output),output,'external-action',{step:card.spec.step,action:card.action,adapter:card.approvalRequest.adapter,params:{...card.params,text:'Другой payload'}});
  assert.throws(()=>journal.operation(tmp,'begin',{...card.spec,approval:host.receipt(altered)},host.environment),/requestId/);
  assert.deepEqual(state(output),before);
  const begun=journal.operation(tmp,'begin',{...card.spec,approval:host.receipt(card.approvalRequest)},host.environment);assert.equal(begun.pending.approval.verification,'adapter-verified');
 });
 check('agent effect reports cannot save, retry or hide an unknown external outcome',()=>{
  const output=create(),host=trusted(),card=journal.operation(tmp,'next',{output});
  const begun=journal.operation(tmp,'begin',{...card.spec,approval:host.receipt(card.approvalRequest)},host.environment);
  const current=journal.operation(tmp,'recover',{output},host.environment),before=state(output),log=trace(output);assert.equal(current.operation,'reconcile');
  assert.throws(()=>journal.execute(tmp,current.spec,host.environment),/повтор действия запрещён/);
  assert.throws(()=>journal.operation(tmp,'begin',{output,step:'write'},host.environment),/текущего шага/);
  for(const command of ['save','retry','fail']){
   const spec={...begun.save,content:{text:'receipt'},reason:'Невозможно проверить',effect:{status:'not-applied',reference:'agent says so'}};
   assert.throws(()=>journal.operation(tmp,command,spec,host.environment),/Заявление агента/);
  }
  const unknown=host.receipt(current.effectRequest,'unknown');assert.throws(()=>journal.operation(tmp,'retry',{output,attemptId:begun.pending.id,effect:unknown},host.environment),/не подтвердила/);
  assert.deepEqual(state(output),before);assert.equal(trace(output),log);
  journal.operation(tmp,'save',{...begun.save,content:{text:'receipt'},effect:host.receipt(current.effectRequest,'applied')},host.environment);
  assert.equal(journal.operation(tmp,'finish',{output,resultName:'receipt.json'}).status,'completed');
 });
 check('verified not-applied allows a new attempt but old approval and effect receipts cannot be replayed',()=>{
  const output=create(),host=trusted(),card=journal.operation(tmp,'next',{output});
  const oldApproval=host.receipt(card.approvalRequest),first=journal.operation(tmp,'begin',{...card.spec,approval:oldApproval},host.environment);
  const reconcile=journal.operation(tmp,'next',{output},host.environment),notApplied=host.receipt(reconcile.effectRequest,'not-applied');
  journal.operation(tmp,'retry',{output,attemptId:first.pending.id,effect:notApplied},host.environment);
  const next=journal.operation(tmp,'next',{output},host.environment);
  assert.deepEqual(reconcile.effectRequest.adapter,card.approvalRequest.adapter);
  const started=trace(output).trim().split('\n').map(JSON.parse).find(event=>event.type==='step_started'&&event.id===first.pending.id);
  assert.deepEqual(started.approval,first.pending.approval);
  assert.throws(()=>journal.operation(tmp,'begin',{...next.spec,approval:oldApproval},host.environment),/requestId/);
  const second=journal.operation(tmp,'begin',{...next.spec,approval:host.receipt(next.approvalRequest)},host.environment);assert.notEqual(second.pending.id,first.pending.id);
  assert.throws(()=>journal.operation(tmp,'retry',{output,attemptId:second.pending.id,effect:notApplied},host.environment),/requestId/);
  assert.equal(journal.operation(tmp,'next',{output}).operation,'reconcile');
 });
}finally{ctx.close();}
