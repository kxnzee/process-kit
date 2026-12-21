'use strict';
const c=require('../fixture')(),{write,fs,path,assert,check}=c;
// Use the same physical path as the CLI when the temp directory is a link or an 8.3 alias.
const tmp=fs.realpathSync.native(c.tmp);
const {execFileSync}=require('node:child_process');
const {survey}=require('../../tools/lib/config/access');
const mcpList=require('../../tools/lib/integrations/mcp-list');
const {projectKey}=require('../../tools/lib/integrations/client-servers');
const settings={local:'local'};
function sections(map){write('.gigacode/settings.json',JSON.stringify({mcpServers:map},null,2));}
// Файл настроек клиента в прогоне задаётся явно: иначе сверка читала бы настоящий файл машины
// и результат зависел бы от того, какие серверы подняты у разработчика.
const CLIENT='client-settings.json';
function clientSettings(map){write(CLIENT,JSON.stringify({mcpServers:map},null,2));}
clientSettings({});
// Записи о подтверждении запуска читаются из файла клиента по пути копии, поэтому прогон подсовывает
// свой файл той же переменной, какой его подсовывает клиент. Пустой список — ожидающий запуск.
process.env.QWEN_CODE_MCP_APPROVALS_PATH=path.join(tmp,'approvals.json');
function approvals(entries){
 const records=Object.fromEntries(Object.entries(entries||{}).map(([name,state])=>[name,typeof state==='string'?{hash:'fixture',status:state}:{hash:'fixture',...state}]));
 write('approvals.json',JSON.stringify({[projectKey(tmp)]:records},null,2));
}
approvals();
function service(result,name){return result.services.find(item=>item.service===name);}
try{
 execFileSync('git',['init','--initial-branch=my'],{cwd:tmp,stdio:'ignore'});

 check('MCP-001: mcp list parsing keeps name, address and state and does not invent values',()=>{
  const result=mcpList.parse(['✓ rk-jira: https://api.example.invalid/jira/mcp (http) - Connected','✓ rk-bitbucket: node .gigacode/mcp/bitbucket-mcp/dist/index.js (stdio) - Connected','✗ rk-stdio: node missing.js (stdio) - Disconnected (timed out after 10000ms)','  запуск: .gigacode/mcp/bitbucket-mcp/dist/index.js','мусор без имени'].join('\n'));
  assert.deepEqual(result.servers.map(item=>item.name),['rk-jira','rk-bitbucket','rk-stdio']);
  assert.equal(result.servers[0].url,'https://api.example.invalid/jira/mcp');
  assert.equal(result.servers[0].state,'ready');
  assert.equal(result.servers[1].url,null);
  assert.equal(result.servers[1].transport,'stdio');
  assert.equal(result.servers[2].state,'failed');
  assert.equal(result.unknown.length,1);
  const statuses=['Подключение: готово','Подключение: недоступно','Подключение: не готово','Подключение: ожидается','Подключён'];
  const localized=mcpList.parse(statuses.map(status=>'✓ rk-jira: '+status).join('\n'));
  assert.deepEqual(localized.servers.map(server=>server.state),['ready','failed','failed',null,'ready']);
 });

 check('MCP list rejects contradictory markers and merges repeated endpoints after URL continuations',()=>{
  for(const mark of ['✗','✘','×']){
   for(const status of ['Connected','Ready','Pending approval','Подключён']){
    assert.equal(mcpList.parse(mark+' rk-jira: '+status).servers[0].state,null);
   }
  }
  assert.equal(mcpList.byName(mcpList.parse('● _jira: Pending approval'),new Map()).get('_jira').state,null);
  const parse=lines=>mcpList.byName(mcpList.parse(lines.join('\n'))).get('one');
  const first='✓ one: Connected\n  url: https://one.invalid/path';
  const second='✓ one: Connected\n  url: https://two.invalid/path';
  const unknown='● one: https://one.invalid/path (http) - Unknown';
  for(const lines of [[first,second],[second,first],[first,second,first],[first,second,unknown],[unknown,first,second]]){
   assert.equal(parse(lines).state,null);
   assert.equal(parse(lines).url,null);
  }
  assert.equal(parse(['✓ one: Connected','  transport: http','  url: https://one.invalid/path']).url,'https://one.invalid/path');
  const unclear=parse(['✓ one: Connected','  two Unknown','  url: https://two.invalid/path']);
  assert.equal(unclear.url,null);
  assert.equal(unclear.state,null);
  for(const rows of [[first,second],[second,first],[first,second,first]]){
   const merged=parse(['✓ one: Connected',...rows.map(row=>row.split('\n')[1])]);
   assert.equal(merged.state,null);
   assert.equal(merged.url,null);
  }
  assert.ok(mcpList.parse('✗ rk-jira: Disconnected\n  transport: Unknown').unknownNames.has('transport'));
  for(const rows of [['✓ one: https://one.invalid https://two.invalid (http) - Connected'],
    ['✓ one: node calendar.js (stdio) - Connected\n  url: https://one.invalid (http)'],
    ['✓ one: Connected\n  transport: stdio\n  url: https://one.invalid'],
    ['✓ one: node calendar.js (stdio) - Connected','✓ one: https://one.invalid (http) - Connected']]){
   assert.equal(parse(rows).state,null);
   assert.equal(parse([...rows].reverse()).state,null);
  }
  for(const suffix of [';tenant=b',',alt',')v2']){
   assert.equal(parse([first,first+suffix]).state,null);
   assert.equal(parse([first,'✓ one: https://one.invalid/path'+suffix+' (http) - Connected']).state,null);
  }
  assert.equal(parse(['✓ one: https://one.invalid/(stdio)/jira (http) - Connected']).state,'ready');
  assert.equal(parse(['✓ one: Connected','• ● unrelated: Unknown','  url: https://other.invalid']).state,'ready');
  assert.equal(parse(['✓ one: Connected','  url: https://one.invalid/path?x=1,https://two.invalid']).state,null);
  assert.equal(parse(['✓ one: node "C:/My Tools/bridge.js" (stdio) - Connected']).script,'C:/My Tools/bridge.js');
  assert.equal(parse(['✓ one: node "C:/My Tools/bridge.js" (stdio) - Connected',
   '✓ one: node "C:/Other Tools/bridge.js" (stdio) - Connected']).state,null);
  assert.equal(mcpList.byName(mcpList.parse('● личный: Pending approval'),new Map()).get('личный').state,null);
  assert.ok(mcpList.parse('● -jira: Pending approval').unknownNames.has('-jira'));
  const shell=parse(['✓ one: sh -c "node bridge.js --token=MARKER" (stdio) - Connected']);
  assert.equal(shell.script,null);
  assert.equal(shell.state,null);
  assert.ok(mcpList.parse('• ● -jira: Pending approval').unknownNames.has('-jira'));
  assert.ok(mcpList.parse('• ● Jira Personal: Pending approval').unknownNames.has('Jira Personal'));
  for(const quotedName of ['"one"',"'one'"]){
   assert.equal(parse(['✓ one: Connected','• ● '+quotedName+': Unknown']).state,null);
  }
  assert.equal(parse(['✓ one: Connected','• ● "one personal": Unknown']).state,'ready');
  assert.ok(mcpList.parse('• ● "one personal": Unknown').unknownNames.has('one personal'));
  assert.equal(parse(['✓ one: node bridge.js && node other.js (stdio) - Connected']).state,null);
  assert.equal(parse(['✓ one: https://one.invalid (streamablehttp) - Connected','  transport: streamable-http']).state,'ready');
  const unknownCommand=mcpList.parse('✓ one: Connected\n• ● two: sh -c "node bridge.js --token=MARKER" (stdio) - Unknown');
  assert.deepEqual(unknownCommand.unknown,['строка 2']);
  assert.ok(!JSON.stringify(unknownCommand).includes('MARKER'));
  assert.equal(parse(['✓ one: node bridge.js --config settings.json (stdio) - Connected']).state,'ready');
  const quoted='  url: "https://two.invalid"';
  assert.equal(parse(['✓ one: Connected',quoted]).url,'https://two.invalid');
  assert.equal(parse(['✓ one: Connected','  httpUrl: "https://one.invalid"']).url,'https://one.invalid');
  assert.equal(parse([first,'  httpUrl: https://one.invalid/path']).state,'ready');
  for(const rows of [[first,quoted],[quoted,first]]){
   assert.equal(parse(['✓ one: Connected',...rows]).state,null);
  }
  for(const name of ['url','httpUrl','address','адрес']){
   for(const prefix of ['✓ unrelated: Connected','• ● unrelated: Unknown']){
    for(const value of ['Pending approval','https://other.invalid (http) - Pending approval']){
     assert.ok(mcpList.parse(prefix+'\n  '+name+': '+value).unknownNames.has(name));
    }
   }
  }
  const continued=mcpList.parse('• ● one: Unknown\n  url: invalid\n  url: invalid\n  url: https://one.invalid');
  assert.equal(continued.uncertain.length,1);
  assert.equal(parse(['✓ one: node other.ts (stdio) - Connected']).state,null);
  assert.equal(parse(['✓ one: Connected','● -one: Pending approval']).state,'ready');
  assert.equal(parse(['✓ one: Connected','• ● one personal: Pending approval']).state,'ready');
  for(const marker of ['●','• ●']){
   assert.ok(mcpList.parse(marker+' rk-jira - Подключение: ожидается').unknownNames.has('rk-jira'));
   assert.ok(mcpList.parse(marker+' @jira: Pending approval').unknownNames.has('@jira'));
  }
  assert.ok(!JSON.stringify(mcpList.parse('• node bridge.js --token=MARKER: failed')).includes('MARKER'));
  assert.ok(mcpList.parse('● Jira Personal (http) - Pending approval').unknownNames.has('Jira Personal'));
  const uvx=mcpList.parse('✓ one: uvx mcp-atlassian (stdio) - Connected');
  assert.equal(mcpList.byName(uvx,new Map()).get('one').state,null);
  assert.equal(mcpList.byName(uvx,new Map(),new Set(['one'])).get('one').state,'ready');
  const args=mcpList.parse('• node bridge.js --token=MARKER: failed');
  assert.ok(![...args.unknownNames].some(name=>name.includes('MARKER')));
  assert.equal(parse([first,'  • URL: https://two.invalid']).state,null);
  assert.ok(mcpList.parse('● rk-jira — Подключение: ожидается').unknownNames.has('rk-jira'));
  const other=mcpList.parse('✓ one: npx mcp-remote https://one.invalid (stdio) - Connected');
  assert.equal(mcpList.byName(other,new Map(),new Set(['one'])).get('one').state,'ready');
  assert.equal(mcpList.byName(other,new Map()).get('one').state,null);
  assert.equal(other.servers[0].url,null);
  const fields=['  url: https://one.invalid (sse)','  transport: http'];
  for(const pair of [fields,[...fields].reverse()])assert.equal(parse(['✓ one: Connected',...pair]).state,null);
  const nested=parse(['✓ one: https://one.invalid/mcp,backup=https://user:MARKER@two.invalid (http) - Connected']);
  assert.equal(nested.state,null);
  assert.ok(!JSON.stringify([...nested.conflictingUrls]).includes('MARKER'));
  assert.ok(mcpList.parse('● rk-jira Подключение: ожидается').unknownNames.has('rk-jira'));
  const spaced='C:/My Tools/.gigacode/mcp/mcp-email/dist/index.js';
  assert.equal(parse(['✓ one: node '+spaced+' (stdio) - Connected']).script,spaced);
  assert.equal(parse([first,'• URL: https://two.invalid']).state,null);
  const hidden=mcpList.parse('? one: https://a.invalid,https://user:MARKER@b.invalid');
  assert.ok(!JSON.stringify(hidden).includes('MARKER'));
  assert.equal(parse([first,first]).state,'ready');
  assert.equal(parse(['✓ one: Connected',first]).url,'https://one.invalid/path');
 });

 check('MCP-002: a section without an address is not equal to a local server with a script',()=>{
  sections({'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']},'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'}});
  const result=survey(tmp,{clientFile:CLIENT});
  assert.deepEqual(service(result,'bitbucket-ci-alias').candidates,[]);
  assert.deepEqual(service(result,'mail-alias').candidates,[]);
  assert.equal(service(result,'bitbucket-ci-alias').decision,'нет дубля');
  assert.equal(service(result,'jira-sigma-alias').decision,'нет дубля');
  assert.equal(service(result,'jira-sigma-alias').source,'defaultServer');
  assert.equal(service(result,'jira-sigma-alias').server,'rk-jira');
 });

 // Состояние подъёма из настроек не читается и не нужно: сервер выбирается по совпавшей точке
 // доступа, а поднимет его клиент в следующей сессии.
 check('MCP-003: a declared candidate on the same access point binds without a live client',()=>{
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-jira-2':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  const result=survey(tmp,{clientFile:CLIENT});
  const jira=service(result,'jira-sigma-alias');
  assert.deepEqual(jira.candidates.map(item=>item.server),['rk-jira-2']);
  assert.equal(jira.candidates[0].level,'проектный файл');
  assert.equal(jira.decision,'автопривязка');
  assert.equal(jira.target,'rk-jira-2');
  // Чем подтверждено состояние — настройки: поднятие здесь не заявляется.
  assert.equal(jira.evidence,'config');
  assert.equal(jira.inSession,false);
  assert.equal(jira.verified,true);
  assert.equal(service(result,'bitbucket-ci-alias').decision,'нет дубля');
 });

 check('a server named only in the saved client output does not become a binding',()=>{
  sections({'rk-jira':{httpUrl:'https://demo.invalid/jira'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('mcp-list.txt','✗ alternate: https://demo.invalid/jira (http) - Disconnected');
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  const jira=service(result,'jira-sigma-alias');
  assert.equal(jira.candidates[0].state,'failed');
  assert.equal(jira.candidates[0].inSession,false);
  // Совпадение есть, имени нет ни в одной настройке: это отдельный вердикт, а не «нет дубля».
  assert.equal(jira.decision,'кандидат не объявлен в настройках');
  assert.deepEqual(jira.choices,[]);
  assert.equal(jira.replacedDelivery,null);
 });

 check('MCP candidates are grouped by their complete set of addresses',()=>{
  const shared='https://demo.invalid/jira',second='https://other.invalid/jira';
  const section=(a,b)=>({env:{FIRST_URL:a,SECOND_URL:b}});
  const candidates=(other)=>{
   write('mcp-list.txt','✓ one: Connected\n✓ two: Connected');
   sections({'rk-jira':{httpUrl:shared},one:section(shared,second),two:other});
   return service(survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'}),'jira-sigma-alias');
  };
  const different=candidates(section(shared,'https://third.invalid/jira'));
  assert.deepEqual(different.candidates.map(item=>item.server),['one','two']);
  assert.equal(different.decision,'вопрос человеку');
  // Поднято ли что-то из этого — решение человека, а не признак: одинаковый вопрос задаётся и когда
  // сервер поставки поднят, и когда он лежит. Раньше поднятый сервер поставки оставлял сверку без
  // вердикта, а единственный поднятый кандидат привязывался сам.
  for(const listing of ['✓ rk-jira: Connected\n✗ one: Disconnected\n✗ two: Disconnected',
                        '✗ rk-jira: Disconnected\n✓ one: Connected\n✓ two: Connected']){
   write('mcp-list.txt',listing);
   const asked=service(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}),'jira-sigma-alias');
   assert.equal(asked.decision,'вопрос человеку');
   assert.deepEqual(asked.choices,['one','two']);
   // Пока выбора нет, работает сервер поставки, и его секция не предлагается к вырезке.
   assert.equal(asked.server,'rk-jira');
   assert.equal(asked.replacedDelivery,null);
  }
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},mcpNames:{'jira-sigma-alias':'two'}}));
  try{
   write('mcp-list.txt','✓ one: Connected\n✓ two: Connected');
   const chosen=service(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}),'jira-sigma-alias');
   assert.equal(chosen.decision,'привязка сохранена');
   assert.equal(chosen.server,'two');
   assert.equal(chosen.replacedDelivery.server,'two');
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});}
  const reordered=candidates(section(second,shared));
  assert.deepEqual(reordered.candidates.map(item=>item.server),['one']);
  assert.equal(reordered.decision,'автопривязка');
 });

 check('client address sets distinguish local servers and HTTP uses its transport address',()=>{
  const shared='https://demo.invalid/jira';
  sections({'rk-jira':{httpUrl:shared}});
  clientSettings({
   one:{env:{FIRST_URL:shared,SECOND_URL:'https://one.invalid'}},
   two:{env:{FIRST_URL:shared,SECOND_URL:'https://two.invalid'}},
   other:{httpUrl:'https://other.invalid',env:{MONITOR_URL:shared}}
  });
  try{
   write('mcp-list.txt','✓ one: Connected\n✓ two: Connected\n✓ other: Connected');
   const jira=service(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}),'jira-sigma-alias');
   assert.deepEqual(jira.candidates.map(item=>item.server),['one','two']);
   assert.equal(jira.candidates[0].urlKey,'FIRST_URL');
   assert.equal(jira.decision,'вопрос человеку');
  }finally{clientSettings({});}
 });

 check('a second alias keeps a supply section that the first alias can replace',()=>{
  const url='https://demo.invalid/jira';
  sections({'rk-jira':{httpUrl:url},one:{httpUrl:url}});
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},mcpNames:{'jira-delta-alias':'rk-jira'}}));
  try{
   write('mcp-list.txt','✓ one: Connected');
   const result=survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'});
   const jira=service(result,'jira-sigma-alias');
   assert.equal(jira.decision,'автопривязка');
   assert.equal(jira.replacedDelivery,null);
   assert.deepEqual(result.displacedSections,[]);
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});}
 });

 check('MCP-004: a name from the owner overrides the supply default and is visible as the source',()=>{
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:{'jira-sigma-alias':'my-jira'}}));
  try{
   const result=survey(tmp,{clientFile:CLIENT});
   const jira=service(result,'jira-sigma-alias');
   assert.equal(jira.server,'my-jira');
   assert.equal(jira.source,'my/mcpNames');
   assert.deepEqual(jira.binding,{server:'my-jira',level:'my'});
   assert.deepEqual(result.extraServers.map(item=>item.server),[]);
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});}
 });

 check('MCP-005: names without a default and without an owner name stay unbound',()=>{
  // Справочник поставки привязывает все свои имена, поэтому случай «без defaultServer»
  // собирается на копии справочника: у meta-alias убирается секция поставки.
  const master=JSON.parse(fs.readFileSync(path.join(tmp,'config/master/config.json'),'utf8'));
  master.mcpServersAlias['meta-alias'].defaultServer=null;
  write('config/master/config.json',JSON.stringify(master,null,2));
  const result=survey(tmp,{clientFile:CLIENT});
  for(const name of ['meta-alias']){
   const item=service(result,name);
   assert.equal(item.server,null);assert.equal(item.source,'не привязано');assert.equal(item.verified,false);
  }
 });

 check('MCP-006: saved mcp list output adds session candidates and flags servers without a service name',()=>{
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'}});
  write('mcp-list.txt',['✓ rk-jira: https://api.example.invalid/jira/mcp (http) - Connected','✓ rk-unknown: https://api.example.invalid/unknown/mcp (http) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  assert.equal(service(result,'jira-sigma-alias').inSession,true);
  assert.deepEqual(result.extraServers.map(item=>item.server),['rk-unknown']);
  assert.equal(result.listFile,'mcp-list.txt');
 });

 check('MCP-007: a local server raised from another folder is the same access point, not a choice',()=>{
  sections({'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('mcp-list.txt',['✓ mcp-email: node C:/Work/personal-copy/.gigacode/mcp/mcp-email/dist/index.js (stdio) - Connected','✓ rk-bitbucket: node .gigacode/mcp/bitbucket-mcp/dist/index.js (stdio) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  assert.deepEqual(service(result,'mail-alias').candidates.map(item=>item.server),['mcp-email']);
  assert.equal(service(result,'mail-alias').decision,'автопривязка');
  assert.equal(service(result,'mail-alias').match,'файл запуска секции поставки');
  // Поднятое имя секции поставки не становится вторым кандидатом: сверять нечего.
  assert.deepEqual(service(result,'bitbucket-ci-alias').candidates,[]);
 });

 check('MCP-008: a personal local server is bound by the address in its env, not by its folder',()=>{
  sections({'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid',BITBUCKET_TOKEN:'$secret:rk-bitbucket/BITBUCKET_TOKEN'}},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  clientSettings({'my-bitbucket':{command:'node',args:['C:/Work/personal/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid',BITBUCKET_TOKEN:'$secret:my-bitbucket/BITBUCKET_TOKEN'}}});
  write('mcp-list.txt',['✓ my-bitbucket: node C:/Work/personal/bitbucket-mcp/dist/index.js (stdio) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  const bitbucket=service(result,'bitbucket-ci-alias');
  assert.deepEqual(bitbucket.candidates.map(item=>item.server),['my-bitbucket']);
  assert.equal(bitbucket.candidates[0].level,'файл клиента');
  assert.equal(bitbucket.candidates[0].inSession,true);
  assert.equal(bitbucket.candidates[0].url,'https://bitbucket.example.invalid');
  assert.equal(bitbucket.match,'адрес секции поставки (BITBUCKET_URL)');
  assert.equal(bitbucket.decision,'автопривязка');
  assert.deepEqual(result.extraServers.map(item=>item.server),[]);
 });

 check('MCP-009: a personal server on another address is not a candidate for the alias',()=>{
  sections({'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid'}}});
  clientSettings({'other-bitbucket':{command:'node',args:['C:/Work/personal/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://another.example.invalid'}}});
  write('mcp-list.txt',['✓ other-bitbucket: node C:/Work/personal/bitbucket-mcp/dist/index.js (stdio) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  assert.deepEqual(service(result,'bitbucket-ci-alias').candidates,[]);
  assert.deepEqual(service(result,'bitbucket-ci-alias').decision,'нет дубля');
  // Поднятый сервер с другим адресом не привязан ни к одному алиасу — он виден отдельно.
  assert.deepEqual(result.extraServers.map(item=>item.server),['other-bitbucket']);
 });

 check('MCP-010: only *_URL values are read from the client file, credentials never reach the report',()=>{
  sections({'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid'}}});
  clientSettings({'my-bitbucket':{command:'node',args:['C:/Work/personal/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid',BITBUCKET_TOKEN:'значение-токена-не-уходит'}}});
  write('mcp-list.txt',['✓ my-bitbucket: node C:/Work/personal/bitbucket-mcp/dist/index.js (stdio) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  assert.ok(!JSON.stringify(result).includes('значение-токена-не-уходит'),'значение доступа попало в вывод сверки');
  // Сервер без адреса в файле клиента не даёт кандидата: сравнение по пути запуска остаётся
  // за поднятым сервером, а файл клиента сам по себе ничего не подтверждает.
  clientSettings({'silent-server':{command:'node',args:['C:/Work/personal/x/index.js'],env:{SOME_TOKEN:'прочее-значение'}}});
  const quiet=survey(tmp,{clientFile:CLIENT});
  assert.ok(!JSON.stringify(quiet).includes('прочее-значение'),'из файла клиента в вывод попало не-адресное значение');
  assert.deepEqual(service(quiet,'bitbucket-ci-alias').candidates,[]);
 });

 check('MCP-011: the displaced supply section is named for removal and the kept name is not offered as unused',()=>{
  clientSettings({});
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-jira-2':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('mcp-list.txt','✓ rk-jira-2: Connected');
  const result=survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'});
  assert.equal(service(result,'jira-sigma-alias').decision,'автопривязка');
  // Чистку называет явная строка: секция поставки и поднятое имя, которое её закрыло.
  assert.deepEqual(result.displacedSections,[{service:'jira-sigma-alias',section:'rk-jira',server:'rk-jira-2'}]);
  // Ни выжившая секция, ни секция поставки не должны попадать в «Секции без алиаса»: иначе
  // регламент вырезал бы то, что остаётся работать.
  assert.ok(!result.unusedSections.includes('rk-jira-2'),'выжившая секция попала в список секций без алиаса');
  assert.ok(!result.unusedSections.includes('rk-jira'),'секция поставки попала в список секций без алиаса');
 });

 check('MCP-012: a binding to a name the machine does not know asks the person',()=>{
  clientSettings({});
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  const mine=names=>write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:names}));
  try{
   mine({'jira-sigma-alias':'rk-jira1'});
   const typo=survey(tmp,{clientFile:CLIENT});
   assert.equal(service(typo,'jira-sigma-alias').bindingKnown,false);
   assert.equal(service(typo,'jira-sigma-alias').decision,'привязка ведёт на неизвестное имя');
   // Опечатка в привязке не вытесняет секцию поставки и не проходит как здоровая.
   assert.deepEqual(typo.displacedSections,[]);
   mine({'jira-sigma-alias':'rk-jira'});
   const ok=survey(tmp,{clientFile:CLIENT});
   assert.equal(service(ok,'jira-sigma-alias').bindingKnown,true);
   assert.notEqual(service(ok,'jira-sigma-alias').decision,'вопрос человеку');
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});}
 });

 check('MCP-013: one matching candidate does not rewrite a binding the owner made to another server',()=>{
  clientSettings({});
  // my-jira — выбор человека (свой адрес, кандидатом сверки не является), rk-jira-2 — дубль
  // секции поставки с тем же адресом: раньше этот случай проходил как «автопривязка».
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-jira-2':{httpUrl:'https://api.example.invalid/jira/mcp'},'my-jira':{httpUrl:'https://own.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:{'jira-sigma-alias':'my-jira'}}));
  try{
   write('mcp-list.txt','✓ rk-jira-2: Connected');
   const result=survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'});
   const jira=service(result,'jira-sigma-alias');
   assert.equal(jira.bindingKnown,true);
   assert.deepEqual(jira.candidates.map(item=>item.server),['rk-jira-2']);
   // Выбор человека остаётся действующим: кандидат сверки не превращает его в перепривязку, а
   // остаётся рядом в choices — записать его можно только явным --select.
   assert.equal(jira.decision,'привязка сохранена');
   assert.deepEqual(jira.choices,['rk-jira-2']);
   // Разрешение остаётся на выборе человека, а не уезжает на кандидата сверки.
   assert.equal(jira.server,'my-jira');
   assert.equal(jira.source,'my/mcpNames');
   // Секция поставки не предлагается к вырезке, пока привязка ведёт на другое имя.
   assert.deepEqual(result.displacedSections,[]);
   // Подсказка под таблицей — что берёт на себя агент: она не должна звать перезаписывать карту.
   const out=execFileSync('node',[path.join(__dirname,'..','..','tools','lib','config','access.js'),'--client',CLIENT,'--list','mcp-list.txt'],{cwd:tmp,encoding:'utf8'});
   assert.ok(!/Привязки для access apply:.*jira-sigma-alias/.test(out),'сверка предложила записать привязку поверх существующей: '+out);
   // Строка таблицы остаётся спокойной: действующая привязка названа сохранённой, а не расхождением.
   assert.ok(!/перепривязк/i.test(out),'сверка всё ещё зовёт менять привязку человека: '+out);
   assert.ok(/jira-sigma-alias\s+my-jira\s+my\/mcpNames/.test(out),'строка таблицы потеряла привязку человека: '+out);
   // Действующая привязка не требует повторной записи.
   write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:{'jira-sigma-alias':'rk-jira-2'}}));
   assert.equal(service(survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'}),'jira-sigma-alias').decision,'привязка сохранена');
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});}
 });

 check('MCP-014: an unreadable settings file and unparsed client lines are reported, not swallowed',()=>{
  const ACCESS=path.join(__dirname,'..','..','tools','lib','config','access.js');
  clientSettings({});
  // Неразобранный файл проектных настроек: эталон сверки (секция поставки) недоступен, а молчаливое
  // «нет дубля» и пустой список секций читаются человеком как порядок.
  write('.gigacode/settings.json','{ тут не JSON');
  const broken=survey(tmp,{clientFile:CLIENT});
  assert.ok(broken.settingsNote&&/не читается/.test(broken.settingsNote),'сверка молчит о неразобранном файле проектных настроек');
  assert.equal(service(broken,'jira-sigma-alias').verified,false,'вердикт назван подтверждённым без эталона сверки');
  const plain=execFileSync('node',[ACCESS,'--client',CLIENT],{cwd:tmp,encoding:'utf8'});
  assert.ok(/Файл настроек копии не читается/.test(plain),'обычный вывод survey потерял отметку о файле настроек: '+plain);
  const status=execFileSync('node',[ACCESS,'status','--client',CLIENT],{cwd:tmp,encoding:'utf8'});
  assert.ok(/Файл настроек копии не читается/.test(status),'режим status потерял отметку о файле настроек: '+status);
  assert.ok(/"settingsNote"/.test(execFileSync('node',[ACCESS,'status','--json','--client',CLIENT],{cwd:tmp,encoding:'utf8'})),'--json status потерял отметку о файле настроек');
  // Отсутствующий файл — та же ситуация: секции поставки приходят вместе с копией, и их отсутствие
  // означает повреждённую копию, а не отказ от серверов поставки.
  fs.rmSync(path.join(tmp,'.gigacode/settings.json'),{force:true});
  const absent=survey(tmp,{clientFile:CLIENT});
  assert.ok(absent.settingsNote&&/не читается/.test(absent.settingsNote),'сверка молчит об отсутствующем файле настроек копии');
  write('.gigacode/settings.json','{}');
  // Строки вывода клиента, которые разбор не признал сервером: их счётчик жил только в --json.
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('mcp-list.txt',['✓ rk-jira: https://api.example.invalid/jira/mcp (http) - Connected','мусор без имени'].join('\n'));
  assert.equal(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}).unknownLines.length,1);
  const listed=execFileSync('node',[ACCESS,'--list','mcp-list.txt','--client',CLIENT],{cwd:tmp,encoding:'utf8'});
  assert.ok(/не разобранные как серверы: 1/.test(listed),'обычный вывод survey потерял счётчик неразобранных строк: '+listed);
 });

 check('MCP-015: a credential written straight into an address never reaches the report and matching still works',()=>{
  const MARKER='ТокенПрямоВUrl';
  // Значение доступа иногда записано прямо в адрес секции — в userinfo и в запросе. Дубль с
  // чистым адресом задаёт ожидание: точка доступа (хост и путь) от очистки не меняется.
  sections({'rk-jira':{httpUrl:`https://ou:${MARKER}@api.example.invalid/jira/mcp?token=${MARKER}`},'rk-jira-2':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:`https://u:${MARKER}@bitbucket.example.invalid?token=${MARKER}`}},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  clientSettings({'my-bitbucket':{command:'node',args:['C:/Work/personal/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid'}}});
  write('mcp-list.txt',['✓ rk-jira-2: https://api.example.invalid/jira/mcp (http) - Connected','✓ my-bitbucket: node C:/Work/personal/bitbucket-mcp/dist/index.js (stdio) - Connected'].join('\n'));
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  assert.ok(!JSON.stringify(result).includes(MARKER),'значение из адреса секции попало в вывод сверки');
  const jira=service(result,'jira-sigma-alias');
  assert.equal(jira.reference.url,'https://api.example.invalid/jira/mcp');
  assert.deepEqual(jira.candidates.map(item=>item.server),['rk-jira-2']);
  assert.equal(jira.decision,'автопривязка');
  const bitbucket=service(result,'bitbucket-ci-alias');
  assert.equal(bitbucket.reference.url,'https://bitbucket.example.invalid');
  // Личный сервер описан чистым адресом и совпадает с засорённым адресом секции: сверка не сломана.
  assert.deepEqual(bitbucket.candidates.map(item=>item.server),['my-bitbucket']);
  assert.equal(bitbucket.decision,'автопривязка');
  // Разбор вывода клиента очищает адрес и не сохраняет исходную строку.
  const parsed=mcpList.parse(`✓ rk-jira: https://ou:${MARKER}@api.example.invalid/jira/mcp?token=${MARKER} (http) - Connected`);
  assert.equal(parsed.servers[0].url,'https://api.example.invalid/jira/mcp');
  assert.ok(!JSON.stringify(parsed).includes(MARKER),'сохранённая строка клиента содержит значение из адреса');
 });

 // Личные серверы объявлены в файле настроек клиента, и у локальной секции поставки своего адреса
 // нет: без этого файла сверка видит только имена копии.
 check('MCP-016: a server declared only in the client settings file takes part in matching',()=>{
  sections({'rk-bitbucket':{command:'node',args:['.gigacode/mcp/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid'}},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  clientSettings({'my-bitbucket':{command:'node',args:['C:/Work/personal/bitbucket-mcp/dist/index.js'],env:{BITBUCKET_URL:'https://bitbucket.example.invalid'}}});
  const result=survey(tmp,{clientFile:CLIENT});
  const bitbucket=service(result,'bitbucket-ci-alias');
  assert.deepEqual(bitbucket.candidates.map(item=>item.server),['my-bitbucket']);
  assert.equal(bitbucket.candidates[0].level,'файл клиента');
  assert.equal(bitbucket.decision,'автопривязка');
  assert.equal(bitbucket.target,'my-bitbucket');
  assert.deepEqual(service(result,'mail-alias').candidates,[],'сервер без точки доступа подставлен дублем');
 });

 // Недоступный источник сведений — не «дублей нет»: сравнивать было не с чем, и прежнюю привязку
 // нельзя назвать битой только потому, что имя прочесть не удалось.
 check('MCP-017: an unreadable source skips matching openly and keeps a saved binding unjudged',()=>{
  const ACCESS=path.join(__dirname,'..','..','tools','lib','config','access.js');
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:{'meta-alias':'meta'}}));
  try{
   clientSettings({meta:{url:'https://mapp.sberbank.ru/api/edge/mcps/virtual-mcps/119/mcp'}});
   const known=survey(tmp,{clientFile:CLIENT});
   assert.equal(service(known,'meta-alias').decision,'привязка сохранена');
   assert.equal(service(known,'meta-alias').bindingKnown,true,'имя из файла настроек клиента осталось неизвестным машине');
   assert.equal(service(known,'meta-alias').declared,true);
   assert.ok(!known.clientNote&&!known.settingsNote&&!known.approvalsNote,'сверка пожаловалась на читаные файлы: '+JSON.stringify({c:known.clientNote,s:known.settingsNote,a:known.approvalsNote}));
   write(CLIENT,'{ тут не JSON');
   const blind=survey(tmp,{clientFile:CLIENT});
   assert.equal(blind.clientSettings.readable,false);
   assert.equal(blind.matched,false,'сопоставление названо выполненным без файла настроек клиента');
   assert.ok(blind.services.every(item=>item.decision==='сопоставление пропущено'),'без файла клиента сверка вынесла вердикты: '+JSON.stringify(blind.services.map(item=>[item.service,item.decision])));
   assert.ok(blind.services.every(item=>!item.verified),'вердикт назван подтверждённым без сведений о серверах машины');
   assert.match(blind.clientNote,/не читается/);
   assert.match(blind.clientNote,/сопоставление/);
   const plain=execFileSync('node',[ACCESS,'--client',CLIENT],{cwd:tmp,encoding:'utf8'});
   assert.match(plain,/Файл настроек клиента не читается/);
   assert.doesNotMatch(plain,/Привязки ведут на неизвестное машине имя/,'прежняя привязка обвинена из-за недоступного файла: '+plain);
   assert.match(plain,/имя не объявлено/,'привязка из mcpNames выдана известное машине подключение: '+plain);
   assert.match(execFileSync('node',[ACCESS,'status','--json','--client',CLIENT],{cwd:tmp,encoding:'utf8'}),/"clientNote"/);
   // Сохранённый ответ человека дополняет настройки: сопоставление возвращается, а предупреждение остаётся.
   write('mcp-list.txt','✓ meta: https://mapp.sberbank.ru/api/edge/mcps/virtual-mcps/119/mcp (http) - Connected');
   const listed=survey(tmp,{clientFile:CLIENT,listFile:'mcp-list.txt'});
   assert.equal(listed.matched,true,'сохранённый ответ клиента не вернул сопоставление');
   assert.equal(service(listed,'meta-alias').decision,'привязка сохранена');
   assert.equal(service(listed,'meta-alias').inSession,true,'поднятие из ответа клиента не дошло до сверки');
   assert.match(execFileSync('node',[ACCESS,'--client',CLIENT,'--list','mcp-list.txt'],{cwd:tmp,encoding:'utf8'}),/Файл настроек клиента не читается/);
  }finally{fs.rmSync(path.join(tmp,'config/my/config.json'),{force:true});clientSettings({});}
 });

 // Исход подтверждения запуска ведёт клиент: сверка читает его файл по пути копии и сама ничего
 // не подтверждает, а прочесть файл — отдельный исход, не «всё подтверждено».
 check('MCP-018: the client approval file tells waiting from rejected and never an approval',()=>{
  const ACCESS=path.join(__dirname,'..','..','tools','lib','config','access.js');
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-confluence':{httpUrl:'https://api.example.invalid/wiki/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  clientSettings({});
  approvals({'rk-jira':'approved','rk-confluence':'rejected'});
  const result=survey(tmp,{clientFile:CLIENT});
  assert.equal(result.approvals.readable,true);
  assert.equal(service(result,'jira-sigma-alias').approval,'recorded','запись клиента о подтверждении не дошла до сверки');
  assert.equal(service(result,'confluence-sigma-alias').approval,'rejected');
  // Клиент спрашивает подтверждение только для секций, объявленных в этой копии.
  assert.equal(service(result,'onework-alias').approval,'not-gated');
  const plain=execFileSync('node',[ACCESS,'--client',CLIENT],{cwd:tmp,encoding:'utf8'});
  const row=(name)=>plain.split('\n').find(line=>line.trim().startsWith(name))||'';
  assert.match(row('jira-sigma-alias'),/объявлен/,'подтверждённую секцию сверка не назвала поднятой: '+plain);
  assert.match(row('confluence-sigma-alias'),/отклонён/);
  assert.match(row('bitbucket-ci-alias'),/ожидает подтверждения/);
  assert.match(row('onework-alias'),/имя не объявлено/);
  fs.rmSync(process.env.QWEN_CODE_MCP_APPROVALS_PATH,{force:true});
  const blind=survey(tmp,{clientFile:CLIENT});
  assert.equal(blind.approvals.readable,false);
  assert.match(blind.approvalsNote,/не читается/);
  assert.ok(blind.services.filter(item=>item.declared).every(item=>item.approval==='unreadable'));
  assert.equal(service(blind,'onework-alias').approval,'not-gated');
  assert.match(execFileSync('node',[ACCESS,'--client',CLIENT],{cwd:tmp,encoding:'utf8'}),/Файл подтверждений клиента не читается/);
  approvals({'rk-jira':'approved','rk-confluence':'rejected'});
 });
}finally{c.close();}
