'use strict';
const fixture=require('../fixture'),c=fixture(),{tmp,write,fs,path,assert,check}=c;
const {execFileSync}=require('node:child_process');
const {catalog}=require('../../tools/lib/entities/process-catalog');
const integration=require('../../tools/lib/integrations/gigacode-run');
const git=(...args)=>execFileSync('git',args,{cwd:tmp,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const personal={schemaVersion:2,teamId:'a',profile:{name:'Ownership Test',email:'ownership@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{}};
function processFile(name,action='example',contexts=[]){
 write(`processes/${name}/PROCESS.md`,`---\nname: ${name}\nversion: 1.0.0\narea: test\nstatus: действует\ndescription: Ownership acceptance\nexample: test\nentry: work\nrequires:\n  actions: [${action}]\n  processes: []\n  context: [${contexts.join(', ')}]\nparams:\n  text: Ownership\n  rule: default\n---\n## Шаги\n### work\n- действие: ${action}\n- артефакт: result\n- следующий: end\n`);
}
try{
 git('init','-b','master');git('config','user.name',personal.profile.name);git('config','user.email',personal.profile.email);
 write('seed.md','seed');git('add','seed.md');git('-c','commit.gpgsign=false','commit','-m','Ownership fixture');
 for(const team of ['a','b','c']){git('branch','team-'+team);processFile('team-'+team+'-report');}
 git('switch','-c','my','--no-track');git('config','branch.my.pushRemote','no_push');
 write('config/my/config.json',JSON.stringify(personal));
 write('config/team/config.json',JSON.stringify({schemaVersion:2,team:{id:'a',name:'A',owners:[]},taskStores:[],codeStores:[],defaults:{}}));
 fs.cpSync(path.join(tmp,'actions/example'),path.join(tmp,'actions/my-custom-action'),{recursive:true});
 const actionFile=path.join(tmp,'actions/my-custom-action/ACTION.md');
 fs.writeFileSync(actionFile,fs.readFileSync(actionFile,'utf8').replace('name: example','name: my-custom-action'));
 write('context/my/preferences/CONTEXT.md','# Preferences\nSynthetic facts.\n');
 for(const name of ['my-report','my-analytics'])processFile(name,'my-custom-action',['my']);

 check('one my branch executes multiple personal Processes sharing a my-prefixed Action and plain Context topic',()=>{
  assert.equal(git('branch','--show-current'),'my');
  const rows=catalog(tmp);assert.equal(rows.complete,true);
  assert.deepEqual(rows.processes.filter(p=>p.level==='my').map(p=>p.name).sort(),['my-analytics','my-report']);
  for(const process of ['my-report','my-analytics']){
   const started=integration.run(tmp,'start',{process,mode:'local',definitionTest:true});
   assert.ok(started.files.includes('context/my/preferences/CONTEXT.md'));
   const card=integration.run(tmp,'next',{output:started.output});assert.equal(card.action,'my-custom-action');
   const begun=integration.run(tmp,'begin',card.spec);
   integration.run(tmp,'save',{...begun.save,content:{text:'Ownership'}});
   assert.equal(integration.run(tmp,'finish',{output:started.output,resultName:'result.json'}).status,'completed');
  }
  assert.deepEqual(git('for-each-ref','--format=%(refname:short)','refs/heads/my').split('\n'),['my']);
 });

 check('a Git branch named like a personal entity does not acquire personal authority',()=>{
  for(const branch of ['my-report','my-analytics']){
   git('switch','-c',branch,'my');
   const rows=catalog(tmp);assert.equal(rows.scope.level,null);assert.equal(rows.scope.personal,false);
   assert.ok(rows.processes.every(p=>p.level==='master'));
   assert.throws(()=>integration.run(tmp,'start',{process:'my-report',mode:'local',definitionTest:true}),/недоступ|владени/i);
   git('switch','my');
  }
 });

 check('multiple primary team branches do not grant access outside the selected team or allow common-to-personal references',()=>{
  const branches=git('for-each-ref','--format=%(refname:short)','refs/heads').split('\n');
  for(const team of ['a','b','c'])assert.ok(branches.includes('team-'+team));
  const names=catalog(tmp).processes.filter(p=>p.level==='team').map(p=>p.name);assert.deepEqual(names,['team-a-report']);
  for(const team of ['b','c'])assert.throws(()=>integration.run(tmp,'start',{process:'team-'+team+'-report',mode:'local',definitionTest:true}),/недоступ|владени/i);
  git('switch','master');processFile('ownership-common','my-custom-action');
  assert.throws(()=>integration.run(tmp,'start',{process:'ownership-common',mode:'local',definitionTest:true}),/недоступ|владени/i);
  git('switch','my');
 });

 check('level checks reject copied upstream files and protect a recorded base offline',()=>{
  const repo=fixture({copy:false}),{spawnSync}=require('node:child_process');
  try{
   const fixtureGit=(...args)=>execFileSync('git',args,{cwd:repo.tmp,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
   const commit=message=>fixtureGit('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m',message);
   const levels=()=>{
    const result=spawnSync(process.execPath,[path.join(__dirname,'../../tools/kit.js'),
     'check','--root',repo.tmp,'--only','levels','--json'],{encoding:'utf8'});
    assert.ok([0,1].includes(result.status),result.stderr);
    return JSON.parse(result.stdout).issues.filter(issue=>issue.level==='E');
   };
   fixtureGit('init','-b','master');
   repo.write('docs/shared.md','Base document\n');
   repo.write('docs/file-to-directory','Base file\n');
   repo.write('docs/directory-to-file/old.md','Base directory\n');
   repo.write('docs/Case-Rename.md','Base spelling\n');
   fixtureGit('add','--','docs');commit('Base');
   const base=fixtureGit('rev-parse','HEAD');
   const upstream=['docs/upstream.md','tools/upstream.js'];
   upstream.forEach(file=>repo.write(file,'Upstream file\n'));
   fs.unlinkSync(path.join(repo.tmp,'docs/file-to-directory'));
   fs.rmSync(path.join(repo.tmp,'docs/directory-to-file'),{recursive:true});
   repo.write('docs/file-to-directory/new.md','Upstream directory\n');
   repo.write('docs/directory-to-file','Upstream file\n');
   fixtureGit('rm','--','docs/Case-Rename.md');
   repo.write('docs/case-rename.md','Upstream spelling\n');
   fixtureGit('add','-A');commit('Shared files');
   fixtureGit('update-ref','refs/remotes/origin/master','HEAD');
   fixtureGit('switch','-c','my',base);
   fixtureGit('config','branch.my.rockitBase',base);
   assert.deepEqual(levels(),[]);

   upstream.forEach(file=>repo.write(file,'Copied and edited locally\n'));
   const copied=levels();
   assert.deepEqual(copied.map(issue=>issue.file).sort(),upstream);
   assert.ok(copied.every(issue=>issue.msg.includes('без исходного коммита')));

   upstream.forEach(file=>fs.unlinkSync(path.join(repo.tmp,file)));
   fixtureGit('update-ref','-d','refs/remotes/origin/master');
   repo.write('docs/shared.md','Edited offline\n');
   const offline=levels();
   assert.deepEqual(offline.map(issue=>issue.file),['docs/shared.md']);
   assert.match(offline[0].msg,/унаследованный файл изменён/);
   fixtureGit('restore','--','docs/shared.md');

   fixtureGit('update-ref','refs/remotes/origin/master','master');
   fixtureGit('merge','--ff-only','origin/master');
   assert.deepEqual(levels(),[]);
   repo.write('tools/upstream.js','Edited after merge\n');
   const merged=levels();
   assert.deepEqual(merged.map(issue=>issue.file),['tools/upstream.js']);
   assert.match(merged[0].msg,/унаследованный файл изменён/);

  }finally{repo.close();}
 });

 check('a clone of a published team preserves and protects its local shared base',()=>{
  const source=fixture({copy:false}),peer=fixture({copy:false}),{spawnSync}=require('node:child_process');
  try{
   const run=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
   const sourceGit=(...args)=>run(source.tmp,...args);
   const commit=(file,message)=>{
    sourceGit('add','--',file);
    sourceGit('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m',message);
   };
   const shared='docs/shared.md',config='config/team/config.json';
   sourceGit('init','-b','master');
   source.write(shared,'Shared version\n');commit(shared,'Shared base');
   sourceGit('switch','--detach','HEAD');
   source.write(shared,'Local shared version\n');commit(shared,'Local update');
   sourceGit('switch','-c','team-a');
   source.write(config,JSON.stringify({schemaVersion:2,team:{id:'a',name:'A',owners:[]},taskStores:[],codeStores:[],defaults:{}}));
   commit(config,'Create team');
   run(peer.tmp,'clone','--no-hardlinks','--branch','team-a','--',source.tmp,'.');

   const errors=()=>{
    const result=spawnSync(process.execPath,[path.join(__dirname,'../../tools/kit.js'),
     'check','--root',peer.tmp,'--only','levels','--json'],{encoding:'utf8'});
    assert.ok([0,1].includes(result.status),result.stderr);
    return JSON.parse(result.stdout).issues.filter(issue=>issue.level==='E');
   };
   assert.deepEqual(errors(),[]);
   peer.write(shared,'Unauthorized team edit\n');
   assert.deepEqual(errors().map(issue=>issue.file),[shared]);
  }finally{peer.close();source.close();}
 });

 check('Git permits another local clone with its own my without creating a global user registry',()=>{
  const other=fixture({copy:false});
  try{
   execFileSync('git',['clone','--no-hardlinks','--no-checkout','--',tmp,other.tmp],{stdio:'pipe'});
   fixture.copyProject(tmp,other.tmp);
   other.write('config/my/config.json',JSON.stringify({...personal,teamId:null}));
   execFileSync('git',['branch','--unset-upstream','my'],{cwd:other.tmp,stdio:'pipe'});
   execFileSync('git',['config','branch.my.pushRemote','no_push'],{cwd:other.tmp,stdio:'pipe'});
   assert.equal(git('branch','--show-current'),'my');
   assert.equal(execFileSync('git',['branch','--show-current'],{cwd:other.tmp,encoding:'utf8'}).trim(),'my');
   const rows=catalog(other.tmp);assert.equal(rows.scope.personal,true);
   assert.deepEqual(rows.processes.filter(p=>p.level==='my').map(p=>p.name).sort(),['my-analytics','my-report']);
  }finally{other.close();}
 });
}finally{c.close();}
