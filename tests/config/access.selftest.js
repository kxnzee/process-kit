'use strict';
const c=require('../fixture')(),{tmp,write,fs,path,assert,check}=c;
const {execFileSync}=require('node:child_process');
const {survey}=require('../../tools/lib/config/access');
const mcpList=require('../../tools/lib/integrations/mcp-list');
const settings={local:'local'};
function sections(map){write('.gigacode/settings.json',JSON.stringify({mcpServers:map},null,2));}
// Файл настроек клиента в прогоне задаётся явно: иначе сверка читала бы настоящий файл машины
// и результат зависел бы от того, какие серверы подняты у разработчика.
const CLIENT='client-settings.json';
function clientSettings(map){write(CLIENT,JSON.stringify({mcpServers:map},null,2));}
clientSettings({});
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

 check('MCP-003: without session status the same address only triggers a client check',()=>{
  sections({'rk-jira':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-jira-2':{httpUrl:'https://api.example.invalid/jira/mcp'},'rk-bitbucket':{args:['.gigacode/mcp/bitbucket-mcp/dist/index.js']},'rk-email':{args:['.gigacode/mcp/mcp-email/dist/index.js']}});
  const result=survey(tmp,{clientFile:CLIENT});
  assert.deepEqual(service(result,'jira-sigma-alias').candidates.map(item=>item.server),['rk-jira-2']);
  assert.equal(service(result,'jira-sigma-alias').candidates[0].level,'проектный файл');
  assert.equal(service(result,'jira-sigma-alias').decision,'проверить статус клиента');
  assert.equal(service(result,'bitbucket-ci-alias').decision,'нет дубля');
 });

 check('disconnected duplicate remains visible without replacing the selected server',()=>{
  sections({'rk-jira':{httpUrl:'https://demo.invalid/jira'}});
  write('mcp-list.txt','✗ alternate: https://demo.invalid/jira (http) - Disconnected');
  const result=survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT});
  const jira=service(result,'jira-sigma-alias');
  assert.equal(jira.candidates[0].state,'failed');
  assert.equal(jira.candidates[0].inSession,false);
  assert.equal(jira.decision,'проверить подключение');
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
  for(const listing of ['✓ rk-jira: Connected\n✗ one: Disconnected\n✗ two: Disconnected',
                         '✓ rk-jira: Connected\n✓ one: Connected\n✓ two: Connected']){
   write('mcp-list.txt',listing);
   const activeDefault=service(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}),'jira-sigma-alias');
   assert.equal(activeDefault.decision,'оставить сервер поставки');
   assert.equal(activeDefault.server,'rk-jira');
   assert.equal(activeDefault.replacedDelivery,null);
  }
  write('mcp-list.txt','✓ two: Connected');
  const soleReady=service(survey(tmp,{listFile:'mcp-list.txt',clientFile:CLIENT}),'jira-sigma-alias');
  assert.equal(soleReady.decision,'автопривязка');
  assert.equal(soleReady.target,'two');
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
   assert.equal(service(typo,'jira-sigma-alias').decision,'проверить статус клиента');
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
   assert.equal(jira.decision,'перепривязка: подтвердить замену');
   // Разрешение остаётся на выборе человека, а не уезжает на кандидата сверки.
   assert.equal(jira.server,'my-jira');
   assert.equal(jira.source,'my/mcpNames');
   // Секция поставки не предлагается к вырезке, пока привязка ведёт на другое имя.
   assert.deepEqual(result.displacedSections,[]);
   // Подсказка под таблицей — что берёт на себя агент: она не должна звать перезаписывать карту.
   const out=execFileSync('node',[path.join(__dirname,'..','..','tools','lib','config','access.js'),'--client',CLIENT,'--list','mcp-list.txt'],{cwd:tmp,encoding:'utf8'});
   assert.ok(!/Привязки для access apply:.*jira-sigma-alias/.test(out),'сверка предложила записать привязку поверх существующей: '+out);
   assert.ok(/Перепривязка требует ответа человека:.*jira-sigma-alias.*кандидат rk-jira-2/.test(out),'расхождение привязки не названо отдельным решением: '+out);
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
  assert.ok(/Файл проектных настроек не читается/.test(plain),'обычный вывод survey потерял отметку о файле настроек: '+plain);
  const status=execFileSync('node',[ACCESS,'status','--client',CLIENT],{cwd:tmp,encoding:'utf8'});
  assert.ok(/Файл проектных настроек не читается/.test(status),'режим status потерял отметку о файле настроек: '+status);
  assert.ok(/"settingsNote"/.test(execFileSync('node',[ACCESS,'status','--json','--client',CLIENT],{cwd:tmp,encoding:'utf8'})),'--json status потерял отметку о файле настроек');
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
  // Разбор вывода клиента чистит и адрес, и сохраняемую сырую строку с неразобранными.
  const parsed=mcpList.parse(`✓ rk-jira: https://ou:${MARKER}@api.example.invalid/jira/mcp?token=${MARKER} (http) - Connected`);
  assert.equal(parsed.servers[0].url,'https://api.example.invalid/jira/mcp');
  assert.ok(!JSON.stringify(parsed).includes(MARKER),'сохранённая строка клиента содержит значение из адреса');
 });
}finally{c.close();}
