'use strict';
const ctx=require('../fixture')({copy:false,prefix:'pk MCP пробелы '}),{tmp,write,assert,check}=ctx;
const {check:inspect}=require('../../tools/lib/integrations/local-mcp-check');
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
  assert.ok(!result.lifted&&!result.secrets);
  assert.match(result.hints.join(' '),/--list <файл>/);
  assert.match(result.hints.join(' '),/--secrets <файл>/);
  assert.equal(result.dataAccess,'not-checked');
  assert.ok(result.servers.every(server=>server.clientState==='not-checked'));
  assert.doesNotMatch(result.hints.join(' '),/mcp-approval\.md/);
 });
 write('pending.txt','● rk-jira: https://jira.invalid/mcp (http) - Pending approval');
 result=await inspect(tmp,{listFile:'pending.txt'});
 check('only a pending project server needs client approval',()=>{
  assert.equal(result.servers.find(server=>server.name==='rk-jira').clientState,'pending-approval');
  assert.match(result.hints.find(hint=>hint.includes('mcp-approval.md')),/rk-jira/);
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
