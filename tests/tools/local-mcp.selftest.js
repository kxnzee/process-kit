'use strict';
const ctx=require('../fixture')({copy:false,prefix:'pk MCP пробелы '}),{tmp,write,assert,check}=ctx;
const {check:inspect}=require('../../tools/lib/integrations/local-mcp-check');
const {projectKey}=require('../../tools/lib/integrations/client-servers');
// Записи о подтверждении запуска клиент держит в своём файле по пути копии, и проверка читает его
// той же переменной, что и клиент: иначе исход зависел бы от настроек машины, запустившей прогон.
process.env.GIGACODE_HOME=ctx.path.join(tmp,'profile');
process.env.QWEN_CODE_MCP_APPROVALS_PATH=ctx.path.join(tmp,'.gigacode','tmp','approvals.json');
// Проверка спрашивает у клиента поднятые серверы и имена заведённых ключей живым вызовом, поэтому
// прогон задаёт свой интерфейс: сначала несуществующий — это различимый отказ «клиент не ответил»,
// заготовленный отвечает ниже, отдельным сценарием.
write('client-cli.js','const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv.includes("list-secrets")?"client-keys.txt":"client-lift.txt","utf8"));');
process.env.GIGACODE_CLI=ctx.path.join(tmp,'client-missing-cli.js');
const approve=(...names)=>write('.gigacode/tmp/approvals.json',
 JSON.stringify({[projectKey(tmp)]:Object.fromEntries(names.map(name=>[name,{hash:'fixture',status:'approved'}]))}));
approve('rk-bitbucket','rk-email','rk-jira','rk-onework','alternate');
(async()=>{try{
 const servers=Object.fromEntries(['rk-bitbucket','rk-email'].map((name,i)=>[name,{command:'node',args:[`.\\.gigacode\\mcp\\server-${i}\\dist\\index.js`],env:{PASSWORD:'DO_NOT_FORWARD'}}]));
 write('.gigacode/settings.json',JSON.stringify({mcpServers:servers}));
 let result=await inspect(tmp);check('missing local MCP binaries are reported without installing or connecting',()=>{assert.equal(result.status,'blocked');assert.ok(result.servers.every(server=>server.reason==='server-files'));});
 // Секция с адресом транспорта — удалённый сервер: файлов у неё нет, запускать нечего, и она не
 // «сломанная локальная сборка». Имена ключей берутся из её же объявления (ссылки $secret:).
 const remote={'rk-jira':{httpUrl:'https://jira.invalid/mcp',headers:{'x-jira-token':'$secret:rk-jira/x-jira-token'}},'rk-onework':{httpUrl:'https://onework.invalid/mcp',headers:{Authorization:'Bearer $secret:rk-onework/Authorization'}}};
 write('.gigacode/settings.json',JSON.stringify({mcpServers:{...servers,...remote}}));
 result=await inspect(tmp);
 check('remote sections are reported as remote, never as a broken local entry',()=>{
  assert.deepEqual(result.servers.filter(server=>server.status==='remote').map(server=>server.name),['rk-jira','rk-onework']);
  assert.ok(!result.servers.some(server=>server.reason==='unsupported-entry'));
  assert.equal(result.counts.remote,2);
  assert.equal(result.status,'blocked');
  assert.match(result.hints.join(' '),/rk-install-local-mcp/);
 });
 for(const args of [undefined,null,'not-an-array',[7],[null],[],{}]){
  write('.gigacode/settings.json',JSON.stringify({mcpServers:{...servers,'rk-bitbucket':{command:'node',args}}}));
  result=await inspect(tmp);assert.equal(result.status,'blocked');assert.equal(result.servers[0].reason,'unsupported-entry');
 }
 check('malformed server arguments are reported without crashing or skipping the other server',()=>{assert.equal(result.servers[1].reason,'server-files');});
 write('.gigacode/settings.json',JSON.stringify({mcpServers:servers}));
 for(let i=0;i<2;i++)write(`.gigacode/mcp/server-${i}/dist/index.js`,"if(process.env.PASSWORD==='DO_NOT_FORWARD')process.exit(9);require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'fake',version:'1'}}:{tools:[{name:'fixture-read'}]}})+'\\n');});");
 result=await inspect(tmp,{probe:true});check('stdio probe handles Windows paths and Unicode roots without working credentials',()=>{assert.equal(result.status,'completed',JSON.stringify(result));assert.ok(result.servers.every(server=>server.status==='ready'&&server.tools===1));});
 write('.gigacode/tmp/approvals.json',JSON.stringify({[projectKey(tmp)]:{'rk-email':{status:'rejected'}}}));
 result=await inspect(tmp,{probe:true});
 check('a refused local server is skipped while the other probe still runs',()=>{
  const email=result.servers.find(row=>row.name==='rk-email');
  assert.equal(email.probeSkipped,'rejected');
  assert.equal(email.status,'installed');
  assert.equal(result.servers.find(row=>row.name==='rk-bitbucket').status,'ready');
 });
 approve('rk-bitbucket','rk-email','rk-jira','rk-onework','alternate');
 write('.gigacode/settings.json','{');
 result=await inspect(tmp);
 check('an unreadable project does not establish a list of missing sections',()=>{
  assert.equal(result.status,'blocked');
  assert.equal(result.counts.total,null);
  assert.equal(result.listing.reason,'invalid-settings');
  assert.equal(result.servers.length,0);
 });
 // Следы клиента читаются из сохранённых файлов: сама проверка не поднимает второй экземпляр
 // клиента (он отказывает на защищённом хранилище) и не читает его служебные файлы.
 write('.gigacode/settings.json',JSON.stringify({mcpServers:{...servers,...remote}}));
 write('.gigacode/tmp/mcp-list.txt',['✓ rk-jira: https://jira.invalid/mcp (http) - connected','✗ rk-bitbucket: node .gigacode/mcp/server-0/dist/index.js (stdio) - failed','прочая строка клиента'].join('\n'));
 write('.gigacode/tmp/keys-hidden.txt','[REDACTED]\nrk-jira/x-jira-token\n');
 result=await inspect(tmp,{listFile:'.gigacode/tmp/mcp-list.txt',secretFile:'.gigacode/tmp/keys-hidden.txt'});
 check('lifted count is reported and hidden key names give no verdict',()=>{
  assert.equal(result.status,'completed',JSON.stringify(result));
  assert.equal(result.counts.lifted,1);
  assert.deepEqual(result.lifted.notReady,['rk-bitbucket','rk-email','rk-onework']);
  assert.equal(result.lifted.unknownLines,1);
  assert.match(result.hints.join(' '),/Поднято 1 из 4/);
  assert.equal(result.secrets.usable,false);
  assert.ok(!('missing' in result.secrets),'при скрытых именах вердикт об отсутствии ключей не печатается');
 });
 write('.gigacode/tmp/keys-named.txt','rk-jira/x-jira-token\nmcp-email/PASSWORD\n');
 result=await inspect(tmp,{listFile:'.gigacode/tmp/mcp-list.txt',secretFile:'.gigacode/tmp/keys-named.txt'});
 check('declared key names are named while keys of the person stay unprinted',()=>{
  assert.equal(result.secrets.usable,true);
  assert.deepEqual(result.secrets.found,['rk-jira/x-jira-token']);
  assert.deepEqual(result.secrets.missing,['rk-onework/Authorization']);
  assert.equal(result.secrets.clientOnly,1);
  assert.ok(!JSON.stringify(result).includes('mcp-email/PASSWORD'));
 });
 result=await inspect(tmp);
 check('completed files are reported without pretending that access is ready',()=>{
  assert.equal(result.status,'completed',JSON.stringify(result));
  assert.ok(!result.lifted);
  // Имена ключей объявляет сама копия ссылками $secret:, а заведены ли значения — не проверялось.
  assert.equal(result.secrets.valuesChecked,false,'проверка объявила заведённость значений без проверки');
  assert.deepEqual(result.secrets.names,['rk-jira/x-jira-token','rk-onework/Authorization']);
  assert.equal(result.secrets.declared,2);
  assert.match(result.hints.join(' '),/--list <файл>/);
  assert.match(result.hints.join(' '),/--secrets <файл>/);
  assert.equal(result.dataAccess,'not-checked');
  assert.ok(result.servers.every(server=>server.clientState==='not-checked'));
  assert.doesNotMatch(result.hints.join(' '),/mcp-approval\.md/);
  // Подтверждение спрашивается только у секций этой копии: для всех четырёх есть запись по пути копии.
  assert.equal(result.servers.filter(server=>server.approval==='recorded').length,4);
 });
 // Что делает недоступный файл подтверждений и чего он не позволяет утверждать.
 write('.gigacode/tmp/approvals.json','{ тут не JSON');
 result=await inspect(tmp);
 check('an unreadable approvals file is named instead of reporting everything approved',()=>{
  assert.equal(result.status,'completed',JSON.stringify(result));
  assert.equal(result.approvals.readable,false);
  assert.ok(result.servers.every(server=>server.approval==='unreadable'));
  assert.equal(result.counts.awaitingApproval,0,'отсутствие записей не выдано за ожидающие подтверждения');
  assert.match(result.hints.join(' '),/Файл подтверждений клиента не читается/);
 });
 // Запись другой копии не подтверждает эту: ключом служит путь копии.
 write('.gigacode/tmp/approvals.json',JSON.stringify({[projectKey(tmp)+ctx.path.sep+'чужая-копия']:
  {'rk-jira':{hash:'fixture',status:'approved'}}}));
 result=await inspect(tmp);
 check('records of another copy leave this copy waiting',()=>{
  assert.equal(result.approvals.readable,true);
  assert.equal(result.servers.find(server=>server.name==='rk-jira').approval,'no-record',
   'запись чужой копии подтвердила эту');
  assert.equal(result.counts.awaitingApproval,4);
  assert.match(result.hints.find(hint=>hint.includes('mcp-approval.md')),/rk-jira/);
 });
 write('.gigacode/tmp/approvals.json',JSON.stringify({[projectKey(tmp)]:{'rk-jira':{hash:'fixture',status:'rejected'}}}));
 result=await inspect(tmp);
 check('a rejected server is named as the owner decision it is',()=>{
  assert.equal(result.servers.find(server=>server.name==='rk-jira').approval,'rejected');
  assert.equal(result.servers.some(server=>server.name==='rk-jira'&&server.approvalNeeded),false);
  assert.match(result.hints.join(' '),/Запуск этих серверов отклонён в клиенте: rk-jira/);
 });
 approve('rk-bitbucket','rk-email','rk-jira','rk-onework','alternate');
 write('pending.txt','● rk-jira: https://jira.invalid/mcp (http) - Pending approval');
 result=await inspect(tmp,{listFile:'pending.txt'});
 check('a saved pending status does not override the recorded approval',()=>{
  assert.equal(result.servers.find(server=>server.name==='rk-jira').clientState,'pending-approval');
  assert.equal(result.counts.awaitingApproval,0);
  assert.ok(!result.hints.some(hint=>hint.includes('mcp-approval.md')));
 });
 write('.gigacode/settings.json',JSON.stringify({mcpServers:{...remote,custom:{httpUrl:'https://demo.invalid/other'}}}));
 approve('custom','rk-onework');
 write('client-lift.txt','✓ rk-jira: Connected\n● custom: Pending approval');
 result=await inspect(tmp,{cli:'client-cli.js',secretFile:'.gigacode/tmp/keys-named.txt'});
 check('the live pending list includes custom servers and excludes ready servers with no record',()=>{
  assert.deepEqual(result.servers.filter(row=>row.approvalNeeded).map(row=>row.name),['custom']);
  assert.equal(result.counts.awaitingApproval,1);
  const hint=result.hints.find(row=>row.includes('mcp-approval.md'));
  assert.match(hint,/custom/);
  assert.doesNotMatch(hint,/rk-jira/);
 });
 write('profile/settings.json',JSON.stringify({mcpServers:{custom:{httpUrl:'https://demo.invalid/other',headers:{Authorization:'$secret:other/key'}}}}));
 result=await inspect(tmp,{cli:'client-cli.js',secretFile:'.gigacode/tmp/keys-named.txt'});
 check('a name shared by conflicting declarations cannot establish approval',()=>{
  const custom=result.servers.find(row=>row.name==='custom');
  assert.equal(custom.conflict,true);
  assert.equal(custom.approvalNeeded,undefined);
  assert.equal(result.counts.awaitingApproval,0);
 });
 write('.gigacode/settings.json',JSON.stringify({mcpServers:{...servers,...remote}}));
 approve('rk-bitbucket','rk-email','rk-jira','rk-onework','alternate');
 // Живой ответ клиента разбирается тем же разбором, что и сохранённый снимок: прогон поднимает свой
 // интерфейс, а не настоящий клиент машины.
 write('client-lift.txt',['✓ rk-jira: https://jira.invalid/mcp (http) - connected','✗ rk-bitbucket: node .gigacode/mcp/server-0/dist/index.js (stdio) - failed'].join('\n'));
 write('client-keys.txt','rk-jira/x-jira-token\nmcp-email/PASSWORD\n');
 process.env.GIGACODE_CLI=ctx.path.join(tmp,'client-cli.js');
 result=await inspect(tmp);
 process.env.GIGACODE_CLI=ctx.path.join(tmp,'client-missing-cli.js');
 check('a live client answer names lifted servers and compares key names without a saved file',()=>{
  assert.equal(result.lifted.file,'живой ответ клиента');
  assert.equal(result.counts.lifted,1);
  assert.deepEqual(result.lifted.notReady,['rk-bitbucket','rk-email','rk-onework']);
  assert.match(result.hints.join(' '),/из живого ответа клиента/);
  assert.equal(result.secrets.source,'живой ответ клиента');
  assert.equal(result.secrets.valuesChecked,true);
  assert.deepEqual(result.secrets.found,['rk-jira/x-jira-token']);
  assert.deepEqual(result.secrets.missing,['rk-onework/Authorization']);
  assert.ok(!JSON.stringify(result).includes('mcp-email/PASSWORD'),'ключ человека попал в отчёт проверки');
 });
 const catalog=JSON.parse(ctx.fs.readFileSync(ctx.path.join(ctx.source,'config/master/config.json'),'utf8'));
 const settings=Object.fromEntries(Object.values(catalog.mcpServersAlias).map(({defaultServer})=>[defaultServer,{httpUrl:'https://demo.invalid/'+defaultServer}]));
 delete settings['rk-jira'];
 write('config/master/config.json',JSON.stringify(catalog));
 write('.gigacode/settings.json',JSON.stringify({mcpServers:settings}));
 write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Demo',email:'demo@example.invalid'},storage:{mode:'local'},mcpNames:{'jira-sigma-alias':'alternate'}}));
 for(const [clientState,status] of [['Connected','completed'],['Disconnected','blocked']]){
  write('listing.txt','✓ alternate: https://demo.invalid/rk-jira (http) - '+clientState);
  const selected=await inspect(tmp,{listFile:'listing.txt'});
  assert.equal(selected.status,status);
  assert.ok(selected.servers.some(server=>server.name==='alternate'));
  assert.ok(!selected.servers.some(server=>server.name==='rk-jira'));
  assert.equal(selected.lifted.ready,status==='completed'?1:0);
 }
 }finally{ctx.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
