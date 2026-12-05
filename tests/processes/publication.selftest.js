'use strict';
const ctx=require('../fixture')(),{fs,path,assert,tmp,source,check,write}=ctx;
const {publishDefinition}=require('./publication-helpers');
const journal=require('../../tools/lib/runtime/run-journal'),{lifecycle}=require('../../tools/lib/entities/process-release');
try{
 // The public GigaCode seam requires a real personal scope for private definitions.
 require('node:child_process').execFileSync('git',['init','-b','my'],{cwd:tmp,stdio:'ignore'});
 const jiraStore={adapter:'adapters/jira/ADAPTER.md',fieldInstance:'sigma',enabled:true,
  baseUrl:'https://example.invalid',projects:['DEMO'],modules:[]};
 write('config/my/config.json',JSON.stringify({
  schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},
  taskStores:[{...jiraStore,id:'receipt-jira',mcpServer:'jira-sigma-alias'},
   {...jiraStore,id:'receipt-literal',mcpServer:'fixture-jira-mcp'}],
  codeStores:[],defaults:{},preferences:{}
 }));
 check('checked publication requires the exact result name and data file inventory',()=>{
  const process='my-exact-result',resultName='письмо-отделу.md',typo='письмо-отелу.md';
  const dir=`processes/${process}`,definition=fs.readFileSync(path.join(tmp,'processes/example/PROCESS.md'),'utf8')
   .replace('name: example',`name: ${process}\nresultName: ${resultName}`);
  const expect={resultName,dataFiles:[]},spec={process,expect};
  write(`${dir}/PROCESS.md`,definition.replace(resultName,typo));
  assert.throws(()=>lifecycle(tmp,'validate',spec),/Имя в PROCESS\.md не совпало/);
  write(`${dir}/PROCESS.md`,definition);
  lifecycle(tmp,'validate',spec);
  const {output}=journal.start(tmp,{process,mode:'local',definitionTest:true,inputText:'Исходный текст.',params:{to:'test@example.invalid',subject:'Итог'}});
  journal.operation(tmp,'begin',journal.operation(tmp,'next',{output}).spec);
  const edit=journal.operation(tmp,'next',{output});
  journal.operation(tmp,'save',{...edit.save,content:'Сокращено.'});
  journal.execute(tmp,journal.operation(tmp,'next',{output}).spec);
  const finish=journal.operation(tmp,'next',{output}).spec;
  assert.equal(finish.resultName,resultName);
  assert.throws(()=>journal.operation(tmp,'finish',{...finish,resultName:typo}),/Имя результата по определению/);
  assert.equal(journal.operation(tmp,'next',{output}).operation,'finish');
  journal.operation(tmp,'finish',finish);
  const stray=`${dir}/data/input.json`;
  write(stray,'{}');
  assert.throws(()=>lifecycle(tmp,'publish',{...spec,outputs:[output]}),/Лишние: data\/input\.json/);
  assert.equal(lifecycle(tmp,'status',{process}).status,'validated');
  fs.unlinkSync(path.join(tmp,stray));
  assert.equal(lifecycle(tmp,'publish',{...spec,outputs:[output]}).scope,'local/demo');
 });
 check('act simulation uses a pinned demo case and cannot certify a live effect',()=>{
  fs.cpSync(path.join(tmp,'actions/example'),path.join(tmp,'actions/my-publication-act'),{recursive:true});
  const file=path.join(tmp,'actions/my-publication-act/ACTION.md');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('name: example','name: my-publication-act').replace('kind: transform','kind: act').replace('adapter: none','adapter: jira').replace('[text, rule]','[text, rule, taskStore]'));
  write('processes/my-publication-act/PROCESS.md','---\nname: my-publication-act\nversion: 1.0.0\narea: test\nstatus: действует\npublication: required\ndescription: Definition approval regression\nexample: test\nentry: write\nrequires:\n  actions: [my-publication-act]\n  processes: []\n  context: []\n  config: [master, my]\nparams:\n  text: receipt\n  rule: default\n  taskStore: receipt-jira\n---\n## Шаги\n### write\n- действие: my-publication-act\n- артефакт: receipt\n- следующий: end\n');
  assert.equal(lifecycle(tmp,'validate',{process:'my-publication-act'}).status,'validated');
  const integration=require('../../tools/lib/integrations/gigacode-run');
  const spec={process:'my-publication-act'};
  for(const mode of ['local','demo']){
   const {output}=integration.run(tmp,'start',{...spec,mode,definitionTest:true});
   const card=integration.run(tmp,'next',{output});assert.equal(card.operation,'blocked');assert.equal(card.recovery.code,'demo-effect-unavailable');
   assert.throws(()=>integration.run(tmp,'begin',card.spec),error=>error.recovery?.code==='demo-effect-unavailable');
   assert.throws(()=>lifecycle(tmp,'test',{...spec,outputs:[output]}),/Требуется завершённый/);
  }
  assert.equal(lifecycle(tmp,'publish',spec).scope,'definition');
  assert.equal(lifecycle(tmp,'validate',spec).status,'published');
  const startCase=(name,scenario)=>{
   const demoCase=`processes/${spec.process}/demo/${name}.json`;
   write(demoCase,JSON.stringify(scenario));
   const request={...spec,mode:'demo',definitionTest:true,demoCase,idempotencyKey:'demo-'+name};
   return {request,output:integration.run(tmp,'start',request).output};
  };
  const applied={outcome:'applied',params:{text:'receipt'},content:{text:'receipt'}};
  const fixture=startCase('applied',{effects:{write:[{outcome:'not-applied'},applied]},expect:{receipt:{text:'receipt'}}});
  const run=operation=>integration.run(tmp,operation,{output:fixture.output,step:'write'});
  assert.equal(integration.run(tmp,'start',fixture.request).output,fixture.output);
  assert.equal(run('next').simulated,true);
  assert.throws(()=>run('begin'),error=>error.recovery?.code==='demo-effect-unavailable');
  run('execute');
  run('execute');
  assert.equal(integration.run(tmp,'finish',{output:fixture.output,resultName:'receipt.json'}).status,'completed');
  const rows=fs.readFileSync(path.join(tmp,'outputs',fixture.output,'.run/trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row=>row.type==='step_started').length,2);
  assert.deepEqual(rows.find(row=>row.type==='step_completed').effect,{verification:'simulated',outcome:'applied'});
  assert.equal(lifecycle(tmp,'test',{...spec,outputs:[fixture.output]}).scope,'local/demo');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'processes',spec.process,'publication.json'))).files[fixture.request.demoCase],undefined);
  assert.throws(()=>integration.run(tmp,'start',{...spec,mode:'live',demoCase:fixture.request.demoCase}),/только в demo/);
  const unknown=startCase('unknown',{effects:{write:[{outcome:'unknown'}]}});
  const blocked=integration.run(tmp,'execute',{output:unknown.output,step:'write'});
  assert.equal(blocked.recovery.code,'demo-effect-unknown');
  assert.equal(integration.run(tmp,'recover',{output:unknown.output}).spec.attemptId,blocked.spec.attemptId);
  assert.throws(()=>integration.run(tmp,'retry',blocked.spec),error=>error.recovery?.code==='demo-effect-unavailable');
  fs.unlinkSync(path.join(tmp,unknown.request.demoCase));
  assert.throws(()=>integration.run(tmp,'recover',{output:unknown.output}),error=>error.recovery?.code==='demo-case-changed');
  const mismatch=startCase('mismatch',{effects:{write:[applied]},expect:{receipt:{text:'different'}}});
  integration.run(tmp,'execute',{output:mismatch.output,step:'write'});
  assert.throws(()=>integration.run(tmp,'finish',{output:mismatch.output,resultName:'receipt.json'}),error=>error.recovery?.code==='demo-result-mismatch');
  write(mismatch.request.demoCase,JSON.stringify({effects:{write:[applied]}}));
  assert.throws(()=>integration.run(tmp,'recover',{output:mismatch.output}),error=>error.recovery?.code==='demo-case-changed');
  const host=require('../trusted-integration')(),onlyApproval={verifyApproval:host.environment.verifyApproval};
  const {output}=integration.run(tmp,'start',{...spec,mode:'live'},host.environment);
  const blockedLive=integration.run(tmp,'next',{output},onlyApproval);
  assert.equal(blockedLive.operation,'approval-required');
  assert.deepEqual(blockedLive.recovery.missing,['verifyEffect']);
  const begin={...blockedLive.spec,approval:host.receipt(blockedLive.approvalRequest)};
  assert.throws(()=>integration.run(tmp,'begin',begin,onlyApproval),error=>error.recovery?.code==='act-channel-unavailable');
  const failingHost={...host.environment,verifyApproval(){throw new Error('private-host-detail');}};
  assert.throws(()=>integration.run(tmp,'begin',begin,failingHost),error=>error.recovery?.code==='act-channel-error'&&!error.message.includes('private-host-detail'));
  assert.equal(integration.run(tmp,'begin',begin,host.environment).pending.approval.verification,'adapter-verified');
 });
 check('standard GigaCode uses the start scope and reconciles the attempt through MCP observations',()=>{
  const {run}=require('../../tools/lib/integrations/gigacode-run');
  const base={process:'my-publication-act',mode:'live',slug:'scope'};
  const readOnly=run(tmp,'start',base).output;
  const blocked=run(tmp,'next',{output:readOnly});
  assert.equal(blocked.recovery.code,'act-outside-request');
  assert.throws(()=>run(tmp,'begin',{...blocked.spec,authorizedActs:['write']}),error=>error.recovery?.code==='act-outside-request');
  for(const path of ['missing','write/child'])assert.throws(()=>run(tmp,'start',{...base,authorizedActs:[path]}),/authorizedActs/);
  assert.throws(()=>run(tmp,'start',{...base,mode:'demo',authorizedActs:['write']}),/authorizedActs/);
  const request={...base,authorizedActs:['write'],idempotencyKey:'act-scope'};
  const {output,access}=run(tmp,'start',request);
  assert.equal(run(tmp,'start',request).output,output);
  assert.throws(()=>run(tmp,'start',{...request,authorizedActs:[]}),/с другими параметрами/);
  const waiting=run(tmp,'next',{output});
  assert.equal(waiting.operation,'blocked');
  assert.equal(waiting.recovery.code,'act-access-required');
  assert.deepEqual(waiting.recovery.access.read,access.read);
  assert.throws(()=>run(tmp,'begin',waiting.spec),error=>error.recovery?.code==='act-access-required');
  const record={schemaVersion:1,runId:access.runId,bindings:[{requestId:access.read[0].requestId,identity:'test-user'}]};
  const saveAccess=value=>write(`outputs/${output}/${access.file}`,JSON.stringify(value));
  saveAccess({...record,runId:'other-run'});
  assert.throws(()=>run(tmp,'begin',waiting.spec),error=>error.recovery?.code==='act-access-required');
  saveAccess({...record,bindings:[{requestId:'other-connection',identity:'test-user'}]});
  assert.equal(run(tmp,'next',{output}).recovery.code,'act-access-required');
  assert.throws(()=>run(tmp,'begin',waiting.spec),error=>error.recovery?.code==='act-access-required');
  saveAccess(record);
  const card=run(tmp,'next',{output});
  assert.equal(card.operation,'begin');
  assert.equal(card.kind,'act');
  const begun=run(tmp,'begin',card.spec);
  assert.equal(begun.pending.approval.verification,'run-scope-recorded');
  const attempt=run(tmp,'recover',{output});
  assert.equal(attempt.operation,'reconcile');
  assert.equal(attempt.attemptId,begun.pending.id);
  const effect={source:'agent-observed',requestId:attempt.effectRequest.id,evidence:'read-back',reference:'CRTEST-412'};
  for(const command of ['save','retry','fail']){
   assert.throws(()=>run(tmp,command,{...attempt.save,content:{text:'receipt'},effect:{...effect,outcome:'unknown'}}),error=>error.recovery?.code==='act-effect-unconfirmed');
  }
  run(tmp,'retry',{...attempt.spec,effect:{...effect,outcome:'not-applied',evidence:'provider-rejection'}});
  const second=run(tmp,'begin',run(tmp,'next',{output}).spec);
  assert.notEqual(second.pending.id,attempt.attemptId);
  const reconcile=run(tmp,'next',{output});
  assert.throws(()=>run(tmp,'save',{...reconcile.save,content:{text:'receipt'},effect:{...effect,outcome:'applied'}}),error=>error.recovery?.code==='act-effect-unconfirmed');
  const observed={...effect,requestId:reconcile.effectRequest.id,outcome:'applied'};
  // The result reached disk just before the save transaction was staged.
  fs.writeFileSync(path.join(reconcile.outputDir,'.run','01-write.json'),JSON.stringify({text:'receipt'},null,2)+'\n');
  for(const command of ['fail','retry']){
   assert.throws(()=>run(tmp,command,{...reconcile.spec,effect:{...observed,outcome:'not-applied'}}),error=>error.recovery?.code==='act-save-incomplete');
  }
  run(tmp,'save',{...reconcile.save,content:{text:'receipt'},effect:observed});
  const rows=fs.readFileSync(path.join(tmp,'outputs',output,'.run/trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.find(row=>row.type==='step_completed').effect.verification,'agent-observed');
  assert.equal(run(tmp,'finish',{output,resultName:'receipt.json'}).status,'completed');
 });
 check('live writes through a literal Jira server use identity read from the selected adapter',()=>{
  const {run}=require('../../tools/lib/integrations/gigacode-run');
  const started=run(tmp,'start',{process:'my-publication-act',mode:'live',authorizedActs:['write'],params:{taskStore:'receipt-literal'}});
  const card=run(tmp,'next',{output:started.output}),access=card.recovery.access;
  assert.equal(card.recovery.code,'act-access-required');
  assert.equal(access.read[0].call,'mcp__fixture-jira-mcp__get_myself');
  assert.throws(()=>run(tmp,'begin',card.spec),error=>error.recovery?.code==='act-access-required');
  write(path.relative(tmp,path.join(started.outputDir,access.file)),JSON.stringify({schemaVersion:1,runId:access.runId,
   bindings:access.read.map(({requestId})=>({requestId,identity:'fixture-only'}))}));
  assert.equal(run(tmp,'begin',run(tmp,'next',{output:started.output}).spec).pending.approval.verification,'run-scope-recorded');
 });
 check('direct live actions keep the authorized adapter route without a planned store',()=>{
  const {run}=require('../../tools/lib/integrations/gigacode-run');
  const source='my-publication-act',process='my-direct-act';
  fs.cpSync(path.join(tmp,'actions',source),path.join(tmp,'actions',process),{recursive:true});
  const recipe=fs.readFileSync(path.join(tmp,'actions',source,'ACTION.md'),'utf8');
  write(`actions/${process}/ACTION.md`,recipe.replace('name: '+source,'name: '+process).replace(', taskStore',''));
  const definition=fs.readFileSync(path.join(tmp,'processes',source,'PROCESS.md'),'utf8');
  write(`processes/${process}/PROCESS.md`,definition.replaceAll(source,process).replace('  taskStore: receipt-jira\n',''));
  lifecycle(tmp,'publish',{process});

  const spec={process,mode:'live'};
  const denied=run(tmp,'start',spec);
  const blocked=run(tmp,'next',{output:denied.output});
  assert.equal(blocked.recovery.code,'act-outside-request');
  assert.throws(()=>run(tmp,'begin',blocked.spec),error=>error.recovery?.code==='act-outside-request');

  const started=run(tmp,'start',{...spec,authorizedActs:['write']});
  assert.equal(started.access,null);
  const card=run(tmp,'next',{output:started.output});
  assert.equal(card.operation,'begin');
  const begun=run(tmp,'begin',card.spec);
  const attempt=run(tmp,'next',{output:started.output});
  assert.equal(attempt.operation,'reconcile');
  assert.equal(attempt.attemptId,begun.pending.id);
  assert.throws(()=>run(tmp,'retry',attempt.spec),error=>error.recovery?.code==='act-effect-unconfirmed');
 });
 check('demo completion requires simulated routes and automatic sources must use fixtures',()=>{
  const demoCase='processes/sdd-stories-report/demo/exercise.json';
  write(demoCase,JSON.stringify({effects:{'expected-write':[{outcome:'applied',content:{text:'unused'}}]}}));
  const process='sdd-stories-report',dataFile=`processes/${process}/fixture.json`;
  const {output}=journal.start(tmp,{process,mode:'demo',definitionTest:true,demoCase,params:{dataFile,wantsMail:false}});
  const begun=journal.operation(tmp,'begin',{output,step:'fetch'});
  const actual=JSON.parse(fs.readFileSync(path.join(tmp,dataFile),'utf8')).result;
  assert.throws(()=>journal.operation(tmp,'save',{...begun.save,content:actual}),error=>error.recovery?.code==='demo-source-execute-required');
  for(const step of ['fetch','read-code','assess'])journal.execute(tmp,{output,step});
  const compose=journal.operation(tmp,'begin',{output,step:'compose'});
  assert.throws(()=>journal.operation(tmp,'save',{...compose.save,content:'Подставленный отчёт'}),error=>error.recovery?.code==='demo-step-execute-required');
  journal.execute(tmp,{output,step:'compose',attemptId:compose.pending.id});
  const gate=journal.operation(tmp,'next',{output});
  journal.operation(tmp,'choose',gate.spec);
  assert.throws(()=>journal.operation(tmp,'finish',{output,resultName:'report.md'}),error=>error.recovery?.code==='demo-effect-unexercised');
  assert.equal(fs.existsSync(path.join(tmp,'outputs',output,'report.md')),false);
 });
 check('report-only finishes before a Jira write without connecting to the write provider',()=>{
  const {run}=require('../../tools/lib/integrations/gigacode-run');
  const process='my-report-before-write',act='my-report-write',source='my-publication-act';
  fs.cpSync(path.join(tmp,'actions',source),path.join(tmp,'actions',act),{recursive:true});
  const recipe=fs.readFileSync(path.join(tmp,'actions',act,'ACTION.md'),'utf8');
  write(`actions/${act}/ACTION.md`,recipe.replace('name: '+source,'name: '+act));
  const definition=fs.readFileSync(path.join(tmp,'processes',source,'PROCESS.md'),'utf8');
  write(`processes/${process}/PROCESS.md`,definition.replace('name: '+source,'name: '+process)
   .replace('entry: write','entry: report\nreportArtifact: report').replace('actions: ['+source+']',`actions: [example, ${act}]`)
   .replace('taskStore: receipt-jira','taskStore: missing-jira')
   .replace('### write','### report\n- действие: example\n- артефакт: report\n- следующий: write\n\n### write').replace('действие: '+source,'действие: '+act));
  lifecycle(tmp,'publish',{process});
  const spec={process,mode:'live',idempotencyKey:'report-without-jira'};
  assert.throws(()=>run(tmp,'start',{...spec,authorizedActs:['write']}),error=>error.recovery?.code==='run-connection-unavailable');
  const started=run(tmp,'start',spec),output=started.output;
  assert.deepEqual(started.connections.connections,[]);
  assert.equal(run(tmp,'start',spec).output,output);
  const begun=run(tmp,'begin',run(tmp,'next',{output}).spec);
  run(tmp,'save',{...begun.save,content:{text:'Результат проверки'}});
  const card=run(tmp,'next',{output});
  assert.equal(card.operation,'finish');
  assert.equal(card.spec.beforeAct,'write');
  assert.throws(()=>run(tmp,'finish',{...card.spec,beforeAct:'other',resultName:'report.json'}));
  const finished=run(tmp,'finish',{...card.spec,resultName:'report.json'});
  assert.deepEqual(JSON.parse(fs.readFileSync(finished.resultFile)),{text:'Результат проверки'});
  assert.deepEqual(run(tmp,'recover',{output}).completion,{beforeAct:'write',artifact:'report'});
  const rows=fs.readFileSync(path.join(finished.outputDir,'.run/trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.filter(e=>e.type==='step_started').map(e=>e.step),['report']);

  const delayed='my-report-after-write';
  const withReportAfter=fs.readFileSync(path.join(tmp,`processes/${process}/PROCESS.md`),'utf8')
   .replace('name: '+process,'name: '+delayed)
   .replace('reportArtifact: report','reportArtifact: final-report')
   .replace('- следующий: end','- следующий: format')
   +'\n### format\n- действие: example\n- артефакт: final-report\n- следующий: end\n';
  write(`processes/${delayed}/PROCESS.md`,withReportAfter);
  lifecycle(tmp,'publish',{process:delayed});
  const unfinished=run(tmp,'start',{process:delayed,mode:'live'}).output;
  const pending=run(tmp,'begin',run(tmp,'next',{output:unfinished}).spec);
  run(tmp,'save',{...pending.save,content:{text:'Промежуточный артефакт'}});
  const blocked=run(tmp,'next',{output:unfinished});
  assert.equal(blocked.operation,'blocked');
  assert.equal(blocked.recovery.code,'act-outside-request');
  assert.throws(()=>run(tmp,'finish',{output:unfinished,beforeAct:'write',resultName:'report.json'}),/reportArtifact/);
  assert.equal(fs.existsSync(path.join(tmp,'outputs',unfinished,'report.json')),false);

  const ambiguous='my-report-ambiguous';
  write(`processes/${ambiguous}/PROCESS.md`,withReportAfter.replace('name: '+delayed,'name: '+ambiguous)
   .replace('reportArtifact: final-report','reportArtifact: report').replace('артефакт: final-report','артефакт: report'));
  assert.throws(()=>lifecycle(tmp,'publish',{process:ambiguous}),/reportArtifact.*ровно в одном шаге/);
 });
 check('report-only finishes with the root report when a child saves a same-named artifact',()=>{
  const {run}=require('../../tools/lib/integrations/gigacode-run');
  const source='my-report-before-write',child='my-shadow-report',process='my-root-report';
  const definition=fs.readFileSync(path.join(tmp,'processes',source,'PROCESS.md'),'utf8');
  write(`processes/${child}/PROCESS.md`,definition.replace('name: '+source,'name: '+child).replace('reportArtifact: report\n',''));
  write(`processes/${process}/PROCESS.md`,definition.replace('name: '+source,'name: '+process)
   .replace('actions: [example, my-report-write]','actions: [example]').replace('processes: []',`processes: [${child}]`)
   .replace('- следующий: write','- следующий: child').replace(/### write[\s\S]*$/,
    `### child\n- процесс: ${child}\n- артефакт: child-result\n- следующий: end\n`));
  for(const name of [child,process])lifecycle(tmp,'publish',{process:name});

  const {output}=run(tmp,'start',{process,mode:'live'});
  const save=text=>{
   const begun=run(tmp,'begin',run(tmp,'next',{output}).spec);
   run(tmp,'save',{...begun.save,content:{text}});
  };
  save('Корневой отчёт');
  run(tmp,'enter',run(tmp,'next',{output}).spec);
  save('Промежуточный артефакт подпроцесса');
  const card=run(tmp,'next',{output}),expected={text:'Корневой отчёт'};
  const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(card.operation,'finish');
  assert.equal(card.spec.beforeAct,'child/write');
  assert.deepEqual(read(card.partialResult),expected);
  const finished=run(tmp,'finish',{...card.spec,resultName:'report.json'});
  assert.deepEqual(read(finished.resultFile),expected);
  assert.equal(run(tmp,'recover',{output}).status,'completed');
  run(tmp,'publish',{output,artifact:'report',name:'copy.json'});
  assert.deepEqual(read(path.join(finished.outputDir,'copy.json')),expected);

  const implicit='my-implicit-report',collector='my-report-collector';
  write(`processes/${collector}/PROCESS.md`,definition.replace('name: '+source,'name: '+collector)
   .replace('reportArtifact: report\n','').replace('actions: [example, my-report-write]','actions: [example]')
   .replace('- следующий: write','- следующий: end').replace(/### write[\s\S]*$/,''));
  write(`processes/${implicit}/PROCESS.md`,definition.replace('name: '+source,'name: '+implicit)
   .replace('entry: report','entry: collect').replace('processes: []',`processes: [${collector}]`)
   .replace('### report\n- действие: example\n- артефакт: report\n- следующий: write',
    `### collect\n- процесс: ${collector}\n- следующий: write`)
   .replace('- следующий: end','- следующий: report')
   +'\n### report\n- действие: example\n- артефакт: report\n- следующий: end\n');
  lifecycle(tmp,'publish',{process:collector});
  assert.throws(()=>lifecycle(tmp,'publish',{process:implicit}),/reportArtifact.*ровно в одном шаге/);
 });
 for(const process of ['example','sdd-stories-report','info-povod'])check(`${process}: validate, every branch, publish and normal run`,()=>{
  const published=publishDefinition(tmp,process);
  assert.equal(published.receipt.status,'published');assert.ok(fs.existsSync(published.normal.resultFile));
  assert.equal(lifecycle(tmp,'status',{process}).status,'published');
  if(process==='sdd-stories-report')assert.ok(fs.existsSync(path.join(tmp,'outputs',published.runs[1].output,'отчёт.md')));
 });
 check('a repeated full cycle with fresh run names writes byte-identical portable receipts',()=>{
  const file=path.join(tmp,'processes/example/publication.json'),before=fs.readFileSync(file,'utf8'),receipt=JSON.parse(before);
  assert.deepEqual(Object.keys(receipt),['schemaVersion','process','status','scope','files']);
  assert.equal(receipt.schemaVersion,2);assert.ok(!('outputs'in receipt));assert.ok(!('updated'in receipt));
  assert.equal(publishDefinition(tmp,'example').receipt.status,'published');
  assert.equal(fs.readFileSync(file,'utf8'),before);
 });
 check('правка опубликованного определения видна проверке предупреждением, а не молчаливым расхождением',()=>{
  const {spawnSync}=require('node:child_process');
  const own=()=>{const report=JSON.parse(spawnSync(process.execPath,[path.join(source,'tools/lib/validation/validate.js'),'--root',tmp,'--only','publication','--json'],{encoding:'utf8'}).stdout);return report.issues.filter(row=>row.file==='processes/example/publication.json');};
  const file=path.join(tmp,'actions/edit-text/ACTION.md'),original=fs.readFileSync(file,'utf8');
  assert.deepEqual(own(),[]);
  try{
   fs.writeFileSync(file,`${original}\nПравка после публикации.\n`);
   const after=own();
   assert.equal(after.length,1);
   // Предупреждение, не ошибка: правка определения не ломает установку, а start всё равно остановит процесс.
   assert.equal(after[0].level,'W');
   assert.match(after[0].msg,/изменилось файлов 1: actions\/edit-text\/ACTION\.md/);
   assert.match(after[0].msg,/definition publish/);
  }finally{fs.writeFileSync(file,original);}
  assert.deepEqual(own(),[]);
 });
 check('correct v1 receipts stay admissible, while stray v2 fields do not become valid evidence',()=>{
  const file=path.join(tmp,'processes/example/publication.json'),portable=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify({...portable,schemaVersion:1,outputs:['синтетический-v1-прогон'],updated:'2026-01-01T00:00:00.000Z'},null,2)+'\n');
  const spec={process:'example'};
  assert.equal(lifecycle(tmp,'status',spec).status,'published');
  assert.equal(journal.start(tmp,{process:'example',mode:'local',inputText:'12 задач.',params:{to:'User',subject:'Status'}}).state.status,'running');
  lifecycle(tmp,'publish',spec);
  const restored=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(restored.schemaVersion,2);assert.equal(restored.status,'published');
  assert.ok(!('outputs'in restored)&&!('updated'in restored));
  assert.deepEqual(Object.entries(restored.files),Object.entries(portable.files));
  for(const patch of [{outputs:['v2-не-переносит-имена-прогонов']},{updated:'2026-01-01T00:00:00.000Z'}]){
   fs.writeFileSync(file,JSON.stringify({...restored,...patch},null,2)+'\n');
   assert.equal(lifecycle(tmp,'status',spec).status,'draft');
  }
  fs.writeFileSync(file,JSON.stringify(restored,null,2)+'\n');
 });
 check('publish normalizes legacy key order, so conversion, republication and a fresh full cycle agree byte-for-byte',()=>{
  const file=path.join(tmp,'processes/example/publication.json'),canonical=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify({schemaVersion:1,process:'example',status:'published',scope:'local/demo',files:Object.fromEntries(Object.entries(canonical.files).reverse()),outputs:['синтетический-v1-порядок'],updated:'2026-01-01T00:00:00.000Z'},null,2)+'\n');
  lifecycle(tmp,'publish',{process:'example'});
  const converted=fs.readFileSync(file,'utf8'),receipt=JSON.parse(converted);
  assert.deepEqual(Object.keys(receipt),['schemaVersion','process','status','scope','files']);
  assert.deepEqual(Object.keys(receipt.files),Object.keys(canonical.files));
  assert.ok(!('outputs'in receipt)&&!('updated'in receipt));
  lifecycle(tmp,'publish',{process:'example'});
  assert.equal(fs.readFileSync(file,'utf8'),converted);
  publishDefinition(tmp,'example');
  assert.equal(fs.readFileSync(file,'utf8'),converted);
 });
 check('a copied receipt does not publish a new process name',()=>{
  fs.cpSync(path.join(tmp,'processes/example'),path.join(tmp,'processes/my-copy'),{recursive:true});
  const file=path.join(tmp,'processes/my-copy/PROCESS.md');fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('name: example','name: my-copy'));
  assert.equal(lifecycle(tmp,'status',{process:'my-copy'}).status,'draft');
  assert.throws(()=>journal.start(tmp,{process:'my-copy',mode:'local',inputText:'12 задач.'}),/не опубликовано/);
 });
 check('a new draft copied without the template receipt remains discoverable but cannot run',()=>{
  const template=path.join(tmp,'processes/example'),folder=path.join(tmp,'processes/catalog-draft');
  fs.cpSync(template,folder,{recursive:true,filter:source=>source!==path.join(template,'publication.json')});
  const file=path.join(folder,'PROCESS.md');fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('name: example','name: catalog-draft'));
  const rows=require('../../tools/lib/entities/process-catalog').catalog(tmp,{level:'master'});
  assert.equal(rows.complete,true);assert.deepEqual(rows.processes.find(p=>p.name==='catalog-draft').publication,{status:'draft',current:false});
  assert.equal(fs.existsSync(path.join(folder,'publication.json')),false);
  assert.throws(()=>journal.start(tmp,{process:'catalog-draft',mode:'local',inputText:'12 задач.',params:{to:'User',subject:'Status'}}),/не опубликовано/);
 });
 check('methodology credential URLs are rejected before a run is created',()=>{
  const before=fs.readdirSync(path.join(tmp,'outputs')).sort(),params={dataFile:'processes/info-povod/fixture.json',methodologyCheck:'yes',runDate:'2026-11-07'};
  for(const suffix of ['?access_token=SYNTHETIC_SECRET','#access_token=SYNTHETIC_SECRET','?api_key=SYNTHETIC_SECRET'])assert.throws(()=>journal.start(tmp,{process:'info-povod',mode:'demo',params:{...params,methodologyUrl:'https://example.invalid/method'+suffix}}),/без учётных данных/);
  assert.deepEqual(fs.readdirSync(path.join(tmp,'outputs')).sort(),before);
 });
 check('a missing action cannot pass publication, even with a previously tested definition',()=>{
  const file=path.join(tmp,'actions/edit-text/ACTION.md'),original=fs.readFileSync(file,'utf8');
  fs.unlinkSync(file);
  try{assert.throws(()=>lifecycle(tmp,'publish',{process:'example'}));}finally{fs.writeFileSync(file,original);}
 });
 check('publishing a root renderer keeps a current receipt and pins its colocated demo',()=>{
  const process='sdd-stories-report',dir=path.join(tmp,'processes',process);
  const definition=path.join(dir,'PROCESS.md'),receipt=path.join(dir,'publication.json');
  const original=fs.readFileSync(definition,'utf8'),published=fs.readFileSync(receipt);
  const renderer=path.join(dir,'report.js'),demoCase=`processes/${process}/demo/root-renderer.json`;
  try{
   fs.copyFileSync(path.join(dir,'renderers/report.js'),renderer);
   fs.writeFileSync(definition,original.replace('/renderers/report.js','/report.js'));
   write(demoCase,JSON.stringify({expect:{'task-records':{meta:{label:'SDD'}}}}));
   const params={dataFile:`processes/${process}/fixture.json`,wantsMail:false};
   lifecycle(tmp,'publish',{process,mode:'demo',params});
   assert.equal(lifecycle(tmp,'status',{process}).status,'published');
   const run=journal.start(tmp,{process,mode:'demo',demoCase,params});
   assert.equal(journal.operation(tmp,'next',{output:run.output}).operation,'execute');
   write(demoCase,JSON.stringify({expect:{'task-records':{meta:{label:'other'}}}}));
   assert.throws(()=>journal.operation(tmp,'next',{output:run.output}),error=>error.recovery?.code==='demo-case-changed');
   assert.equal(lifecycle(tmp,'status',{process}).status,'draft');
  }finally{
   fs.writeFileSync(definition,original);fs.writeFileSync(receipt,published);
   fs.rmSync(renderer,{force:true});fs.rmSync(path.join(tmp,demoCase),{force:true});
  }
 });
 check('classification rejects inconsistent counters and missing members before advancing',()=>{
  const params={dataFile:'processes/info-povod/fixture.json',methodologyCheck:'no',runDate:'2026-11-07'};
  const {output}=journal.start(tmp,{process:'info-povod',mode:'demo',params});
  journal.operation(tmp,'choose',{output,step:'methodology-gate',target:'fetch-sigma'});
  for(const step of ['fetch-sigma','fetch-delta'])journal.execute(tmp,{output,step});
  journal.operation(tmp,'begin',{output,step:'classify-sigma'});
  const card=journal.operation(tmp,'next',{output}),value=require('./publication-helpers').modelResult(tmp,output,card);
  assert.throws(()=>journal.operation(tmp,'save',{...card.save,content:{...value,byClass:{...value.byClass,total:0}}}),/total/);
  assert.throws(()=>journal.operation(tmp,'save',{...card.save,content:{...value,items:value.items.slice(1)}}),/каждую задачу/);
  assert.equal(journal.operation(tmp,'next',{output}).spec.attemptId,card.spec.attemptId);
  journal.operation(tmp,'save',{...card.save,content:value});
  assert.equal(journal.operation(tmp,'next',{output}).spec.step,'classify-delta');
 });
 check('methodology gate is computed and user review cannot be silently accepted',()=>{
  const params={dataFile:'processes/info-povod/fixture.json',methodologyCheck:'yes',methodologyUrl:'https://example.invalid/methodology',runDate:'2026-11-07'};
  assert.throws(()=>journal.start(tmp,{process:'info-povod',mode:'demo',params:{...params,methodologyCheck:'ask'}}),/до start/);
  const run=journal.start(tmp,{process:'info-povod',mode:'demo',params}),output=run.output;
  const gate=journal.operation(tmp,'next',{output});assert.equal(gate.decisionMode,'code');assert.deepEqual(gate.targets,['check-methodology']);
  assert.throws(()=>journal.operation(tmp,'begin',{output,step:'fetch-sigma',decision:'Пропустить'}),/run choose/);
  journal.operation(tmp,'choose',{output,step:'methodology-gate',target:'check-methodology'});
  journal.operation(tmp,'begin',{output,step:'check-methodology'});
  const pending=journal.operation(tmp,'next',{output});assert.equal(pending.stepStatus,'running');
  const value=require('./publication-helpers').modelResult(tmp,output,pending);
  assert.throws(()=>journal.operation(tmp,'save',{...pending.save,content:{...value,matched:1}}),/Счётчики/);
  const partial=structuredClone(value);partial.sections[0].status='matched';partial.matched=1;partial.unverified--;partial.unverifiedSections=partial.unverifiedSections.filter(row=>row.section!==partial.sections[0].section);
  journal.operation(tmp,'save',{...pending.save,content:partial});
  const review=journal.operation(tmp,'next',{output});assert.equal(review.decisionMode,'user');assert.equal(review.requiresApproval,false);assert.equal(review.stepStatus,'pending');
  assert.throws(()=>journal.operation(tmp,'begin',{output,step:'fetch-sigma',decision:'Я согласен'}),/run choose/);
  assert.equal(journal.operation(tmp,'next',{output}).step,'methodology-review');
  assert.throws(()=>journal.operation(tmp,'choose',{...review.spec,target:'fetch-sigma',confirmed:true}),/confirmed/);
  assert.throws(()=>journal.operation(tmp,'choose',{...review.spec,target:'fetch-sigma'}),/нет decision/);
  journal.operation(tmp,'choose',{...review.spec,target:'fetch-sigma',decision:'Человек ответил: продолжай после сверки'});
  assert.equal(journal.operation(tmp,'next',{output}).spec.step,'fetch-sigma');
 });
}finally{ctx.close();}
