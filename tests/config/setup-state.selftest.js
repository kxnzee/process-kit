'use strict';
const fixture=require('../fixture'),ctx=fixture(),{fs,path,assert,tmp,write,check}=ctx;
const {execFileSync,spawnSync}=require('node:child_process'),crypto=require('node:crypto');
const {inspect}=require('../../tools/lib/config/setup-state');
const git=(...args)=>execFileSync('git',args,{cwd:tmp,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const sharedRefs=()=>git('show-ref').split('\n').filter(line=>! / refs\/notes\/ai(?:\/|$)/.test(line)).sort();
const myFile=path.join(tmp,'config/my/config.json');
const personal=()=>({schemaVersion:2,teamId:null,profile:{name:'PRIVATE_PROFILE_NAME',email:'private-profile@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{}});
function ready(){
 if(git('branch','--show-current')!=='my')git('switch','my');
 write('config/my/config.json',JSON.stringify(personal()));
 git('config','--local','user.name','PRIVATE_PROFILE_NAME');git('config','--local','user.email','private-profile@example.invalid');
 git('config','--local','branch.my.pushRemote','no_push');
 execFileSync(process.execPath,['tools/kit.js','hooks-install'],{cwd:tmp,stdio:'pipe'});
}
function files(dir=tmp){
 const values={};
 for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())Object.assign(values,files(p));else values[path.relative(tmp,p)]=e.isSymbolicLink()?fs.readlinkSync(p):crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');}
 return values;
}
try{
 git('init','-b','master');git('config','--local','user.name','Seed');git('config','--local','user.email','seed@example.invalid');write('seed.md','seed');git('add','seed.md');git('-c','commit.gpgsign=false','commit','-m','Seed');
 check('missing personal setup reports absence without inventing saved choices',()=>{
  const result=inspect(tmp);assert.equal(result.personal.state,'missing');assert.equal(result.personalReady,false);assert.equal(result.known.team,'unknown');
  assert.equal(result.personal.configPresent,false);
  assert.ok(result.issues.includes('personal-copy-missing'));
  assert.ok(result.summary.some(row=>row.includes('Личная копия ещё не создана')));
  assert.ok(!result.summary.some(row=>row.includes('Версия RocKit')),'версию называет только готовая копия');
  assert.equal(result.known.storage,'unknown');
  assert.match(result.summary.join(' '),/только на этом компьютере/);
  for(const flags of [[],['--json']]){
   const cli=spawnSync(process.execPath,['tools/kit.js','setup-status',...flags],{cwd:tmp,encoding:'utf8'});
   assert.equal(cli.status,1,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),result);
  }
 });
 check('an open release tag can be the base of a new personal copy',()=>{
  git('tag','release-fixture');
  git('switch','--detach','release-fixture');
  try{
   const result=inspect(tmp);
   assert.equal(result.personal.state,'missing');
   assert.equal(result.personal.branch,'other');
   assert.ok(result.issues.includes('personal-copy-missing'));
  }finally{git('switch','master');}
 });
 check('team configuration gaps are still reported when opening the same commit detached',()=>{
  git('switch','-c','team-tagcheck');
  const file='config/team/config.json';
  write(file,JSON.stringify({team:{id:'tagcheck',name:'TODO: fixture'}}));
  git('add','--',file);
  git('-c','commit.gpgsign=false','commit','-m','Team fixture','--only','--',file);
  try{
   const attached=inspect(tmp).configuration;
   assert.equal(attached.state,'incomplete');
   git('switch','--detach','HEAD');
   assert.deepEqual(inspect(tmp).configuration,attached);
  }finally{git('switch','master');}
 });
 git('config','--local','branch.my.rockitBase',git('rev-parse','HEAD'));
 git('switch','-c','my','--no-track');ready();
 check('existing no-team local setup exports only safe facts',()=>{
  const before=files(),refsBefore=sharedRefs(),result=inspect(tmp);
  assert.equal(result.personalReady,true);assert.equal(result.personal.state,'ready');
  // Метки по форме выпуска в истории этой копии нет и ссылки общего уровня ещё нет: строка о версии
  // обязана сказать это прямо, а не промолчать. Что версия копии не подменяется чужим выпуском,
  // проверяет следующий сценарий — здесь сравнивать цель с историей копии ещё нечем.
  assert.equal(result.release.current,null);
  assert.ok(result.release.note.includes('Ссылка origin/master в копии не найдена'));
  assert.ok(result.summary.some(row=>row.includes('Версия RocKit не определена')));
  assert.deepEqual(result.known,{profile:'configured',team:'without-team',storage:'local'});
  assert.deepEqual(result.connections,{tasks:0,code:0,mcp:0,access:'not-checked'});
  // Среда исполнения во время команд ведёт собственные записи внутри .git (служебные
  // логи .git/ai, заметки refs/notes/ai с их объектами и reflog); инвариант инспекции
  // проверяет все файлы вне .git и защищаемые точки внутри него.
  const watched=map=>Object.fromEntries(Object.entries(map).filter(([key])=>!/^[.]git[\\/]/.test(key)||/^[.]git[\\/](hooks[\\/]|config$|HEAD$|index$)/.test(key)));
  assert.deepEqual(watched(files()),watched(before));
  assert.deepEqual(sharedRefs(),refsBefore);
  for(const value of ['PRIVATE_PROFILE_NAME','private-profile@example.invalid'])assert.ok(!JSON.stringify(result).includes(value));
  const cli=spawnSync(process.execPath,['tools/kit.js','setup-status'],{cwd:tmp,encoding:'utf8'});assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),result);
  const json=spawnSync(process.execPath,['tools/kit.js','setup-status','--json'],{cwd:tmp,encoding:'utf8'});
  assert.equal(json.status,0,json.stderr);assert.equal(json.stdout,cli.stdout);
  assert.equal(spawnSync(process.execPath,['tools/kit.js','setup-status','--json','--extra'],{cwd:tmp}).status,2);
  assert.deepEqual(watched(files()),watched(before));assert.deepEqual(sharedRefs(),refsBefore);
  assert.deepEqual(Object.keys(result).sort(),['version','personalReady','personal','known','protection','connections','configuration','release','issues','summary'].sort());
  assert.notEqual(spawnSync(process.execPath,['tools/kit.js','setup-status','--instructions'],{cwd:tmp}).status,0);
  assert.notEqual(spawnSync(process.execPath,['tools/kit.js','setup-status','unexpected'],{cwd:tmp}).status,0);
 });
 check('a newer shared release is announced without changing readiness of the copy',()=>{
  const head=git('rev-parse','HEAD'),base=sharedRefs();
  try{
   git('tag','v1.0.0',head);
   git('update-ref','refs/remotes/origin/master',head);
   const same=inspect(tmp);
   assert.deepEqual(Object.keys(same.release).sort(),['current','available','behind','newer','networkUsed','note'].sort());
   assert.deepEqual([same.release.current,same.release.available,same.release.newer],['v1.0.0','v1.0.0',false]);
   // Та же копия после появления метки называет свою версию — её же читает установка личной копии.
   assert.ok(same.summary.some(row=>row.includes('Версия RocKit v1.0.0')));
   const tree=git('rev-parse','HEAD^{tree}');
   const ahead=git('commit-tree',tree,'-p',head,'-m','Release fixture');
   git('tag','v1.0.1',ahead);
   git('update-ref','refs/remotes/origin/master',ahead);
   const newer=inspect(tmp);
   assert.deepEqual([newer.release.current,newer.release.available,newer.release.behind,newer.release.newer,newer.release.networkUsed],['v1.0.0','v1.0.1',1,true,false]);
   assert.ok(newer.summary.some(row=>row.includes('Доступен новый выпуск v1.0.1')));
   // Открытый выпуск копии остаётся v1.0.0: доступный новый выпуск не подменяет версию копии.
   assert.ok(newer.summary.some(row=>row.includes('Версия RocKit v1.0.0')));
   assert.equal(newer.summary.filter(row=>row.includes('v1.0.0')).length,1,'версия копии звучит один раз');
   assert.ok(newer.summary.every(row=>!/\brelease\b/.test(row)),'в человеческую строку не попадают имена полей проекции');
   // Свежесть выпуска — отдельный факт: личная копия остаётся готовой, а выпуск сам по себе не готовность.
   assert.equal(newer.personalReady,true);
   assert.equal(JSON.parse(spawnSync(process.execPath,['tools/kit.js','setup-status'],{cwd:tmp,encoding:'utf8'}).stdout).release.available,'v1.0.1');
   // Метка не по форме выпуска («v1.1») стоит выше по истории — выпуском она стать не должна.
   const snapshot=git('commit-tree',tree,'-p',ahead,'-m','Snapshot fixture');
   git('tag','v1.1',snapshot);
   git('update-ref','refs/remotes/origin/master',snapshot);
   const noisy=inspect(tmp);
   assert.deepEqual([noisy.release.current,noisy.release.available,noisy.release.newer],['v1.0.0','v1.0.1',true]);
  }finally{
   git('tag','-d','v1.0.0');git('tag','-d','v1.0.1');git('tag','-d','v1.1');git('update-ref','-d','refs/remotes/origin/master');
   assert.deepEqual(sharedRefs(),base);
  }
 });
 check('a copy without any release tag in its history is reported, not crashed',()=>{
  // Копия стоит на отдельном коммите без помеченного выпуска, а общий уровень уже несёт метку:
  // так выглядит пилотная установка клоном без тегов и личная копия, открытая по согласованному
  // срезу. Число коммитов позади считать не от чего — команда обязана отдать проекцию и код 0,
  // а не стек: на этом состоянии стоит обещание «готовая копия называет свою версию».
  const head=git('rev-parse','HEAD'),base=sharedRefs();
  try{
   const ahead=git('commit-tree',git('rev-parse','HEAD^{tree}'),'-p',head,'-m','Release of the shared level only');
   git('tag','v2.0.0',ahead);
   git('update-ref','refs/remotes/origin/master',ahead);
   const result=inspect(tmp);
   assert.deepEqual([result.release.current,result.release.available,result.release.behind,result.release.newer,result.release.networkUsed],[null,'v2.0.0',0,true,false]);
   assert.ok(result.summary.some(row=>row.includes('Доступен новый выпуск v2.0.0')));
   assert.ok(result.summary.some(row=>row.includes('Версия RocKit не определена')));
   assert.equal(result.personalReady,true,'новый выпуск на общем уровне готовность копии не отменяет');
   const cli=spawnSync(process.execPath,['tools/kit.js','setup-status'],{cwd:tmp,encoding:'utf8'});
   assert.equal(cli.status,0,cli.stderr);
   assert.deepEqual(JSON.parse(cli.stdout).release,result.release);
  }finally{
   git('tag','-d','v2.0.0');git('update-ref','-d','refs/remotes/origin/master');
   assert.deepEqual(sharedRefs(),base);
  }
 });
 check('unreadable release tags are reported as unread rather than as a missing version',()=>{
  // «Метки не прочитаны» и «метки нет» — разные ответы: на отказе человек должен идти за метками,
  // а не решать, что выпуска нет. Строку о версии проверка готовности отдаёт человеку целиком.
  const result=inspect(tmp,(...args)=>(args[0]==='rev-parse'?git(...args):null));
  assert.equal(result.personalReady,true,'отказ чтения меток готовность копии не отменяет');
  assert.equal(result.release.current,null);
  assert.ok(result.release.note.includes('Метки выпуска не прочитаны'));
  assert.ok(result.summary.some(row=>row.includes('Версия RocKit не определена')));
  assert.ok(!result.summary.some(row=>row.includes('выпуска в истории копии нет')),'отказ чтения не звучит как «метки нет»');
 });
 check('MCP bindings are visible without task or code stores',()=>{
  write('config/my/config.json',JSON.stringify({...personal(),mcpNames:{'jira-sigma-alias':'private-jira'}}));
  const result=inspect(tmp);
  assert.deepEqual(result.connections,{tasks:0,code:0,mcp:1,access:'not-checked'});
  assert.match(result.summary.join(' '),/привязок MCP/);
  assert.doesNotMatch(JSON.stringify(result),/private-jira|пока не настроены/);
  ready();
 });
 check('declared connections do not imply verified access or export addresses',()=>{
  const store={kind:'jira',adapter:'adapters/jira/ADAPTER.md',mcpServer:'jira-sigma-alias',baseUrl:'https://PRIVATE_ENDPOINT.invalid',projects:['P']};
  write('config/my/config.json',JSON.stringify({...personal(),taskStores:[{...store,id:'active',enabled:true},{...store,id:'disabled',enabled:false}]}));
  const result=inspect(tmp);assert.equal(result.personalReady,true);assert.equal(result.connections.tasks,1);assert.equal(result.connections.access,'not-checked');assert.ok(!JSON.stringify(result).includes('PRIVATE_ENDPOINT'));
  write('config/my/config.json',JSON.stringify(personal()));
 });
 check('an offline personal copy without a known base needs repair',()=>{
  const key='branch.my.rockitBase',base=git('config','--local','--get',key);
  git('config','--local','--unset',key);
  try{
   const result=inspect(tmp);
   assert.equal(result.personalReady,false);
   assert.ok(result.issues.includes('personal-base-unavailable'));
   git('update-ref','refs/remotes/origin/master',base);
   try{
    assert.equal(inspect(tmp).personalReady,true);
    git('config','--local',key,'f'.repeat(base.length));
    assert.ok(inspect(tmp).issues.includes('personal-base-unavailable'));
   }
   finally{git('update-ref','-d','refs/remotes/origin/master');}
  }finally{git('config','--local',key,base);}
 });
 check('an empty named branch never offers a personal copy to build on',()=>{
  const other=fixture({copy:false}),cwd=other.tmp;
  try{
   require('../fixture').copyProject(ctx.source,cwd);
   const run=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});
   const tag='release-fixture';
   run('init','-b','master');
   const unknown=inspect(cwd);assert.equal(unknown.personal.state,'unknown');assert.ok(unknown.issues.includes('branch-unavailable'));
   assert.ok(unknown.summary.includes('В открытой папке нет доступного коммита RocKit.'));
   run('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m','Release');
   run('tag',tag);run('switch','--detach',tag);
   const open=inspect(cwd);assert.equal(open.personal.state,'missing');assert.ok(open.issues.includes('personal-copy-missing'));
   run('branch','my');
   const existing=inspect(cwd);assert.equal(existing.personal.state,'incomplete');assert.ok(existing.issues.includes('open-existing-personal-copy'));
   run('symbolic-ref','HEAD','refs/heads/master');
   fs.writeFileSync(path.join(cwd,'.git/HEAD'),'garbage\n');
   const broken=inspect(cwd);assert.equal(broken.personal.state,'unknown');assert.ok(broken.issues.includes('git-unavailable'));
   assert.ok(!broken.summary.includes('В открытой папке нет доступного коммита RocKit.'));
   assert.equal(inspect(path.join(cwd,'missing-folder')).issues[0],'git-unavailable');
  }finally{other.close();}
 });
 check('a personal branch without a commit keeps its own diagnostic',()=>{
  const other=fixture({copy:false}),cwd=other.tmp;
  try{
   require('../fixture').copyProject(ctx.source,cwd);
   const run=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});
   run('init','-b','my');
   const result=inspect(cwd);assert.equal(result.personal.state,'incomplete');assert.ok(result.issues.includes('personal-history-missing'));
   assert.ok(!result.summary.includes('В открытой папке нет доступного коммита RocKit.'));
  }finally{other.close();}
 });
 check('state inspection is independent of skill instructions',()=>{
  const dir=path.join(tmp,'.gigacode/skills'),hidden=path.join(tmp,'.gigacode/skills-hidden'),before=inspect(tmp);
  fs.renameSync(dir,hidden);try{assert.deepEqual(inspect(tmp),before);}finally{fs.renameSync(hidden,dir);}
 });
 check('selected team is preserved and no-team excludes an unrelated broken team layer',()=>{
  write('config/team/config.json',JSON.stringify({schemaVersion:2,team:{id:'a',name:'Fixture Team',owners:[]},taskStores:[],codeStores:[],defaults:{}}));
  write('config/my/config.json',JSON.stringify({...personal(),teamId:'a'}));
  assert.equal(inspect(tmp).known.team,'selected');assert.equal(inspect(tmp).personalReady,true);
  write('config/my/config.json',JSON.stringify(personal()));write('config/team/config.json','PRIVATE_BROKEN_TEAM');
  assert.equal(inspect(tmp).personalReady,true);assert.equal(inspect(tmp).known.team,'without-team');
 });
 check('unfinished team settings are distinguished from a ready personal copy without leaking values',()=>{
  write('config/team/config.json',JSON.stringify({schemaVersion:2,team:{id:'a',name:'TODO: PRIVATE_TEAM_NAME',owners:[]},taskStores:[{id:'PRIVATE_ID',adapter:'adapters/TODO/ADAPTER.md',mcpServer:'todo: PRIVATE_SERVER',baseUrl:'https://PRIVATE.invalid'}]}));
  write('config/my/config.json',JSON.stringify({...personal(),teamId:'a'}));
  const result=inspect(tmp);assert.equal(result.personalReady,true);assert.equal(result.known.team,'selected');
  assert.equal(result.configuration.state,'incomplete');
  for(const field of ['team.name','taskStores[0].adapter','taskStores[0].mcpServer'])assert.ok(result.configuration.missing.some(row=>row.file==='config/team/config.json'&&row.field===field));
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  git('switch','master');fs.unlinkSync(myFile);git('switch','-c','team-a');
  const team=inspect(tmp);assert.equal(team.personalReady,false);assert.equal(team.configuration.state,'incomplete');assert.equal(team.configuration.missing.length,3);
  git('switch','my');ready();
 });
 check('missing identity fields preserve already known team and storage choices',()=>{
  write('config/my/config.json',JSON.stringify({...personal(),profile:{name:'TODO: name',email:'confirmed@example.invalid'}}));
  const result=inspect(tmp);assert.equal(result.personalReady,false);assert.equal(result.known.team,'without-team');assert.equal(result.known.storage,'local');assert.equal(result.configuration.state,'incomplete');
  ready();
 });
 check('missing protection cannot turn existing known choices into a fresh installation',()=>{
  fs.unlinkSync(path.join(tmp,'.git/hooks/pre-push'));
  const result=inspect(tmp);assert.equal(result.personalReady,false);assert.equal(result.known.team,'without-team');assert.equal(result.known.storage,'local');assert.ok(result.issues.includes('local-hooks-missing'));
 });
 ready();
 check('invalid personal config is never treated as absent and never leaks an error',()=>{
  write('config/my/config.json','{"PRIVATE_BROKEN https://private.invalid/?token=PRIVATE_TOKEN');
  const result=inspect(tmp);assert.equal(result.personal.state,'invalid');assert.ok(!JSON.stringify(result).includes('PRIVATE_'));assert.ok(!JSON.stringify(result).includes('private.invalid'));
  assert.ok(!result.summary.some(row=>row.includes('Версия RocKit')),'неготовая копия версию не называет');
 });
 fs.unlinkSync(myFile);write('private-target.json','PRIVATE_TARGET');
 let directoryLink=false;
 const myDir=path.dirname(myFile),realDir=path.join(tmp,'config/my-unlinked');
 try{fs.symlinkSync(path.join(tmp,'private-target.json'),myFile);}
 catch(error){
  if(process.platform!=='win32'||!['EPERM','EACCES','ENOTSUP'].includes(error.code))throw error;
  // Directory junctions require no file-symlink privilege and exercise the same path guard.
  fs.renameSync(myDir,realDir);
  try{fs.copyFileSync(path.join(tmp,'private-target.json'),path.join(realDir,'config.json'));fs.symlinkSync(realDir,myDir,'junction');directoryLink=true;}
  catch(linkError){fs.renameSync(realDir,myDir);throw linkError;}
 }
 try{
  check('linked personal config or parent directory is rejected without reading its target',()=>{
   const result=inspect(tmp);assert.equal(result.personal.state,'invalid');assert.ok(!JSON.stringify(result).includes('PRIVATE_TARGET'));
  });
 }finally{
  if(directoryLink){fs.unlinkSync(myDir);fs.renameSync(realDir,myDir);fs.unlinkSync(myFile);}
  else fs.unlinkSync(myFile);
 }
 ready();
 check('existing personal branch or config on another branch requires opening it, never recreation',()=>{
  git('switch','master');let result=inspect(tmp);assert.equal(result.personal.state,'outside-personal');
  fs.unlinkSync(myFile);result=inspect(tmp);assert.ok(result.issues.includes('open-existing-personal-copy'));
  assert.match(result.summary.join(' '),/ветка my уже есть/);
  assert.equal(result.personal.configPresent,null);
  assert.equal(result.configuration.state,'unknown');
  assert.deepEqual(result.protection,{hooks:null,push:null});
  assert.deepEqual(result.connections,{tasks:null,code:null,mcp:null,access:'not-checked'});
  assert.match(result.summary.join(' '),/ещё не проверены/);
  assert.doesNotMatch(result.summary.join(' '),/Настройка личной копии не завершена/);
  git('switch','--detach','HEAD');result=inspect(tmp);
  assert.ok(result.issues.includes('open-existing-personal-copy'));
 });
 ready();
 check('personal chat preferences do not change setup readiness or leak through safe status',()=>{
  const before=fs.readFileSync(myFile),config=JSON.parse(before);
  try{
   for(const preferences of [{addressAs:'PRIVATE_CHAT_ADDRESS',addressMode:'informal',responseDetail:'brief'},{addressAs:null,addressMode:'formal',responseDetail:'detailed'},{responseDetail:'auto'},{}]){
    config.preferences=preferences;fs.writeFileSync(myFile,JSON.stringify(config));
    const result=inspect(tmp);assert.equal(result.personalReady,true);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_CHAT_ADDRESS'));
    assert.equal(Object.hasOwn(result,'preferences'),false);
    const cli=spawnSync(process.execPath,['tools/kit.js','setup-status'],{cwd:tmp,encoding:'utf8'});
    assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),result);
   }
  }finally{fs.writeFileSync(myFile,before);}
 });
 check('interrupted setup with an unfinished storage choice resumes locally without an address',()=>{
  const choices=[
   {mode:'TODO: local или repository',repositoryUrl:'TODO: адрес'},
   {mode:'local',repositoryUrl:'TODO: адрес'},
   {mode:'repository'},
   {mode:'repository',repositoryUrl:''},
   {mode:'repository',repositoryUrl:'TODO: адрес'}
  ];
  for(const storage of choices){
   write('config/my/config.json',JSON.stringify({...personal(),storage}));
   const status=inspect(tmp);
   assert.equal(status.personal.state,'incomplete');
   assert.deepEqual(status.issues,['personal-storage-local-only']);
   assert.equal(status.known.profile,'configured');
   assert.equal(status.known.team,'without-team');
  }
  write('config/my/config.json',JSON.stringify(personal()));
  assert.equal(inspect(tmp).personalReady,true);
 });
 function expectInvalidStorage(storage){
  const working=JSON.stringify({...personal(),storage});
  write('config/my/config.json',working);
  const status=inspect(tmp);
  assert.equal(status.personalReady,false);
  assert.equal(status.personal.state,'invalid');
  assert.deepEqual(status.issues,['personal-config-invalid']);
  assert.equal(status.known.storage,storage.mode??'unknown');
  assert.deepEqual(status.protection,{hooks:null,push:null});
  assert.equal(status.connections.mcp,null);
  if(storage.mode==='local'&&storage.repositoryUrl){
   assert.match(status.summary.join(' '),/config\/my\/config\.json.*storage\.repositoryUrl/);
   assert.doesNotMatch(status.summary.join(' '),/settings\.json/);
  }
  assert.ok(!JSON.stringify(status).includes('PRIVATE_REMOTE'));
  assert.equal(fs.readFileSync(myFile,'utf8'),working);
 }
 check('ambiguous storage fields do not imply a new local setup',()=>{
  const repositoryUrl='https://private.invalid/PRIVATE_REMOTE';
  expectInvalidStorage({mode:'local',repositoryUrl});
  expectInvalidStorage({});
  expectInvalidStorage({repositoryUrl});
  write('config/my/config.json',JSON.stringify(personal()));
 });
 const removeUrl=(...args)=>spawnSync(process.execPath,['tools/kit.js','config','--remove-local-url',...args],{cwd:tmp,encoding:'utf8'});
 check('a misplaced repository URL stays out of diagnostic tools and can be removed without disclosing it',()=>{
  const profile={...personal(),preferences:{responseDetail:'brief'},mcpNames:{'jira-sigma-alias':'private-jira'}};
  const text=JSON.stringify({...profile,storage:{mode:'local',repositoryUrl:'https://private.invalid/PRIVATE_REMOTE'}});
  write('config/my/config.json',text);
  const event=tool_input=>({cwd:tmp,hook_event_name:'PreToolUse',tool_input});
  const {denyRead}=require('../../tools/lib/config/profile-guard');
  for(const input of [{file_path:myFile},{file_path:'./config/my/config.json'},{command:'git diff'},{command:'git diff -- config/my/config.json'},
    {command:'git show HEAD:config/my/config.json'},{command:'cat "config/my/config.json"'},{command:'git diff --cached'},{command:'git status && git diff config/my/config.json'}]){
   assert.ok(denyRead(event(input)),JSON.stringify(input));
  }
  for(const input of [{file_path:'config/my/EXAMPLE.json'},{command:'git status --short'},{command:'git diff --stat'},
   {command:'git diff -- README.md'},{command:'node tools/kit.js setup-status --json'}])assert.ok(!denyRead(event(input)));
  const hook=spawnSync(process.execPath,['tools/lib/config/profile-guard.js'],{cwd:tmp,encoding:'utf8',input:JSON.stringify(event({file_path:myFile}))});
  assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision,'deny');
  assert.doesNotMatch(hook.stdout+hook.stderr,/PRIVATE_REMOTE/);
  assert.notEqual(removeUrl().status,0);
  assert.equal(fs.readFileSync(myFile,'utf8'),text);
  const fixed=removeUrl('--apply');
  assert.equal(fixed.status,0,fixed.stderr);
  assert.doesNotMatch(fixed.stdout+fixed.stderr,/PRIVATE_REMOTE/);
  assert.deepEqual(JSON.parse(fs.readFileSync(myFile,'utf8')),profile);
  assert.ok(!denyRead(event({file_path:myFile})));
  assert.notEqual(removeUrl('--apply').status,0);
  write('config/my/config.json',JSON.stringify(personal()));
 });
 check('new personal setup cannot enable repository storage even with an isolated remote',()=>{
  const url='https://private.invalid/PRIVATE_REMOTE';git('remote','add','mine',url);git('config','--local','branch.my.pushRemote','mine');
  write('config/my/config.json',JSON.stringify({...personal(),storage:{mode:'repository',repositoryUrl:url}}));
  const status=inspect(tmp);
  assert.equal(status.personalReady,false);
  assert.equal(status.personal.state,'incomplete');
  assert.ok(status.issues.includes('personal-storage-local-only'));
  assert.ok(!JSON.stringify(status).includes('PRIVATE_REMOTE'));
 });
 check('saved repository profiles larger than 1 MiB stay ready after local edits',()=>{
  const profile=JSON.parse(fs.readFileSync(myFile,'utf8'));
  const large={...profile,preferences:{note:'а'.repeat(600000)}};
  write('config/my/config.json',JSON.stringify(large));
  git('add','--','config/my/config.json');
  git('-c','commit.gpgsign=false','commit','--only','-m','Existing profile','--','config/my/config.json');
  assert.equal(inspect(tmp).personalReady,true);
  const {repositoryUrl}=profile.storage;
  expectInvalidStorage({mode:'repository'});
  expectInvalidStorage({repositoryUrl});
  expectInvalidStorage({mode:'local',repositoryUrl});
  const before=fs.readFileSync(myFile,'utf8');
  assert.notEqual(removeUrl('--apply').status,0);
  assert.equal(fs.readFileSync(myFile,'utf8'),before);
  write('config/my/config.json',JSON.stringify(profile));
  const result=inspect(tmp);
  assert.equal(result.personalReady,true);
  assert.equal(result.known.storage,'repository');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_REMOTE'));
 });
 check('every effective push address must match storage and differ from origin',()=>{
  const approved='https://private.invalid/PRIVATE_REMOTE',common='https://common.invalid/COMMON_REMOTE',other='https://other.invalid/UNAPPROVED_REMOTE';
  git('remote','add','origin',common);
  const rejected=()=>{const result=inspect(tmp);assert.equal(result.personalReady,false);assert.equal(result.protection.push,false);assert.ok(result.issues.includes('personal-push-mismatch'));assert.equal(result.known.storage,'repository');assert.ok(!JSON.stringify(result).includes('REMOTE'));};
  try{
   for(const address of [other,common]){git('config','--local','--replace-all','remote.mine.pushurl',address);rejected();}
   git('config','--local','--replace-all','remote.mine.pushurl',approved);assert.equal(inspect(tmp).personalReady,true);
   git('config','--local','--add','remote.mine.pushurl',other);rejected();
   git('config','--local','--replace-all','remote.mine.pushurl',approved);
   git('config','--local','remote.origin.pushurl',approved);rejected();
   git('config','--local','--unset-all','remote.origin.pushurl');
   git('remote','set-url','origin',approved);rejected();
  }finally{
   git('config','--local','--unset-all','remote.mine.pushurl');git('remote','remove','origin');
  }
  assert.equal(inspect(tmp).personalReady,true);
 });
 check('a timeout resolving a local repository is unknown, not a request to change push settings',()=>{
  const working=fs.readFileSync(myFile,'utf8'),profile=JSON.parse(working);
  const local=path.join(tmp,'local-repository');
  git('init','--bare',local);
  git('remote','set-url','mine',local);
  write('config/my/config.json',JSON.stringify({...profile,storage:{mode:'repository',repositoryUrl:local}}));
  write('git-timeout.cjs',`
    const cp=require('node:child_process'),run=cp.execFileSync;
    cp.execFileSync=(command,args,options)=>{
      if(command==='git'&&args.includes('--git-common-dir'))throw Object.assign(new Error('PRIVATE_LOCAL'),{code:'ETIMEDOUT'});
      return run(command,args,options);
    };`);
  try{
   assert.equal(inspect(tmp).personalReady,true);
   const run=spawnSync(process.execPath,['--require',path.join(tmp,'git-timeout.cjs'),'tools/lib/config/setup-state.js'],{cwd:tmp,encoding:'utf8'});
   assert.equal(run.status,1);
   assert.deepEqual(JSON.parse(run.stdout).issues,['git-timeout']);
   assert.equal(JSON.parse(run.stdout).personal.state,'unknown');
   assert.doesNotMatch(run.stdout+run.stderr,/PRIVATE_LOCAL/);
  }finally{git('remote','set-url','mine',profile.storage.repositoryUrl);write('config/my/config.json',working);}
 });
 check('an unreadable committed profile never prompts conversion to local storage',()=>{
  const working=fs.readFileSync(myFile,'utf8');
  write('config/my/config.json','{PRIVATE_INVALID');
  git('-c','commit.gpgsign=false','commit','--only','-m','Broken profile','--','config/my/config.json');
  write('config/my/config.json',working);
  const status=inspect(tmp);
  assert.equal(status.personal.state,'unknown');
  assert.deepEqual(status.issues,['personal-storage-unavailable']);
  assert.ok(!JSON.stringify(status).includes('PRIVATE_INVALID'));
 });
 check('valid local settings remain usable when the committed profile is unreadable',()=>{
  ready();
  const status=inspect(tmp);
  assert.equal(status.personalReady,true);
  assert.equal(status.known.storage,'local');
  assert.deepEqual(status.issues,[]);
 });
 check('custom hooks and profile mismatch require specific repair',()=>{
  git('config','--local','core.hooksPath','PRIVATE_CUSTOM_PATH');let result=inspect(tmp);assert.ok(result.issues.includes('custom-hooks-path'));assert.ok(!JSON.stringify(result).includes('PRIVATE_CUSTOM_PATH'));git('config','--local','--unset','core.hooksPath');
  git('config','--local','user.name','Different');result=inspect(tmp);assert.ok(result.issues.includes('local-profile-mismatch'));assert.equal(result.known.profile,'configured');
 });
 check('outside Git returns unknown instead of missing',()=>{
  const other=fixture({copy:false});try{const result=inspect(other.tmp);assert.equal(result.personal.state,'unknown');}finally{other.close();}
 });
 check('broken shared configuration does not get reported as a broken personal file',()=>{
  const file=path.join(tmp,'config/master/config.json'),bytes=fs.readFileSync(file);
  fs.writeFileSync(file,'PRIVATE_SHARED_ERROR');try{const result=inspect(tmp);assert.equal(result.personal.state,'unknown');assert.ok(result.issues.includes('shared-config-unavailable'));assert.ok(!result.issues.includes('personal-config-invalid'));assert.ok(!JSON.stringify(result).includes('PRIVATE_SHARED_ERROR'));}finally{fs.writeFileSync(file,bytes);}
 });
 check('a reopened my recovers the original base from its setup commit when the recorded SHA is stale',()=>{
  const repo=fixture({copy:false}),options={cwd:repo.tmp,encoding:'utf8'};
  try{
   const run=(...args)=>execFileSync('git',args,{...options,stdio:['ignore','pipe','pipe']}).trim();
   const kit=path.join(ctx.source,'tools/kit.js');
   const baseline=['config/master/config.json','.gigacode/hooks/pre-commit','.gigacode/hooks/pre-push'];
   const file='config/my/config.json',key='branch.my.rockitBase';
   run('init','-b','master');
   run('config','--local','user.name',personal().profile.name);
   run('config','--local','user.email',personal().profile.email);
   for(const rel of baseline)repo.write(rel,fs.readFileSync(path.join(ctx.source,rel)));
   run('add','--',...baseline);
   run('-c','commit.gpgsign=false','commit','-m','Shared base');
   run('switch','-c','my','--no-track');
   repo.write(file,JSON.stringify(personal()));
   run('add','--',file);
   run('-c','commit.gpgsign=false','commit','--only','-m','Create my config','--',file);
   run('config','--local','branch.my.pushRemote','no_push');
   execFileSync(process.execPath,[kit,'hooks-install'],options);
   assert.equal(inspect(repo.tmp).personalReady,true);

   const tip=run('rev-parse','HEAD');
   repo.write(file,JSON.stringify({...personal(),preferences:{responseDetail:'brief'}}));
   for(const recorded of [tip,'f'.repeat(tip.length)]){
    run('config','--local',key,recorded);
    assert.equal(inspect(repo.tmp).personalReady,true);
    const validation=spawnSync(process.execPath,[kit,'check','--only','levels','--json'],options);
    assert.equal(validation.status,0,validation.stdout||validation.stderr);
    assert.equal(run('config','--local','--get',key),recorded);
   }
  }finally{repo.close();}
 });
}finally{ctx.close();}
