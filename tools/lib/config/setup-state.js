'use strict';
// Read-only application input. Export facts, never instructions, settings or raw errors.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {inside}=require('../core/safe-path'),{loadConfig,loadMaster}=require('./config');
const {SETTINGS_FILE,clientOwnedOnly}=require('./gigacode-settings');

function unstagedClientSettings(cwd,git){
 if(git('diff','--cached','--quiet','--',SETTINGS_FILE)!==''||git('diff','--quiet','--',SETTINGS_FILE)==='')return false;
 const mode=git('ls-tree','HEAD','--',SETTINGS_FILE)?.split(' ')[0];
 if(!['100644','100755'].includes(mode))return false;
 try{
  const file=inside(cwd,SETTINGS_FILE),stat=fs.lstatSync(file);
  return stat.isFile()&&(mode==='100755')===!!(stat.mode&0o111)&&
   clientOwnedOnly(git('show','HEAD:'+SETTINGS_FILE),fs.readFileSync(file,'utf8'));
 }catch{return false;}
}
// Ближайший шаг неготовой копии человек читает в summary, а не выводит из personal.state.
const UNFINISHED={missing:'Личная копия ещё не создана. Настройка не завершена: нужны выбор команды и способ хранения.',invalid:'Личные настройки повреждены. Пересоздавать копию нельзя, нужна проверка конкретной причины.',incomplete:'Настройка личной копии не завершена. Ближайший шаг — устранить причину из issues.','outside-personal':'Личная копия создана в другой ветке. Настройка продолжится после её открытия.'};
function inspect(cwd){
 const git=(...args)=>{try{return execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}}).trim();}catch{return null;}};
 const result={version:1,personalReady:false,personal:{state:'unknown',configPresent:null,branch:'unknown'},known:{profile:'unknown',team:'unknown',storage:'unknown'},protection:{hooks:false,push:false},connections:{tasks:0,code:0,access:'not-checked'},configuration:{state:'unknown',files:[],missing:[]},issues:[],summary:[]};
 function finish(state){
  result.personal.state=state;
  if(state==='ready')result.summary.push('Личная копия уже настроена. Повторно создавать её не нужно.');
  if(result.known.team==='without-team')result.summary.push('Выбор «без команды» уже сохранён.');
  if(result.known.team==='selected')result.summary.push('Команда уже выбрана в личных настройках.');
  if(result.known.storage==='local')result.summary.push('Хранение только на этом компьютере уже выбрано.');
  if(result.known.storage==='repository')result.summary.push('Хранение в личном репозитории уже выбрано.');
  if(state==='ready')result.summary.push(result.connections.tasks+result.connections.code?'Подключения объявлены; доступ к системам ещё не проверен.':'Подключения к системам пока не настроены.');
  if(result.configuration.state==='incomplete')result.summary.push('В настройках остались незаполненные поля: '+result.configuration.missing.length+'. Личная готовность не означает завершённую настройку подключений.');
  if(!result.personalReady&&UNFINISHED[state])result.summary.push(UNFINISHED[state]);
  return result;
 }
 if(git('rev-parse','--is-inside-work-tree')!=='true'){
  result.issues.push('git-unavailable');
  result.summary.push('Откройте рабочую папку RocKit с доступным Git и повторите проверку.');
  return finish('unknown');
 }
 const branch=git('symbolic-ref','--quiet','--short','HEAD');
 const head=git('rev-parse','--verify','HEAD^{commit}');
 if(head===null&&branch!=='my'){
  result.issues.push('branch-unavailable');
  result.summary.push(branch===null?'Откройте нужную ветку RocKit и повторите проверку.':'В открытой папке нет доступного коммита RocKit.');
  return finish('unknown');
 }
 result.personal.branch=branch==='my'?'personal':'other';
 if(unstagedClientSettings(cwd,git))result.summary.push('В .gigacode/settings.json изменились только локальные блоки клиента: разрешения и список серверов доступа. Файл не подготовлен к коммиту.');
 const hasMy=branch==='my'||git('show-ref','--verify','--quiet','refs/heads/my')!==null;
 try{loadMaster(cwd);}catch{
  result.issues.push('shared-config-unavailable');
  result.summary.push('Не удалось проверить общие настройки этой копии. Личную настройку менять пока нельзя.');
  return finish('unknown');
 }
 if(branch==='my'){
  const base=git('config','--local','--get','branch.my.rockitBase');
  if(head===null)result.issues.push('personal-history-missing');
  else{
   const baseKnown=base===null
    ?git('merge-base',head,'refs/remotes/origin/master')!==null
    :/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)&&git('merge-base','--is-ancestor',base,head)!==null;
   if(!baseKnown){
    result.issues.push('personal-base-unavailable');
    result.summary.push('Не удалось подтвердить коммит, от которого создана личная копия.');
   }
  }
 }
 let my;
 const gaps=require('./setup-gaps');
 function configuration(){
  const files=my?['config/my/config.json']:[];
  const teamBranch=/^(?:team-[a-z0-9]+|promote\/team-[a-z0-9]+\/.+)$/.test(branch);
  const teamSelected=my&&typeof my.teamId==='string'&&!gaps.todo(my.teamId);
  const teamInHead=!my&&branch!=='my'&&!teamBranch&&
   /^100(?:644|755) blob /.test(git('ls-tree','HEAD','--','config/team/config.json')||'');
  if(teamBranch||teamSelected||teamInHead)files.push('config/team/config.json');
  result.configuration=gaps.inspect(cwd,files);
 }
 try{
  const file=inside(cwd,'config/my/config.json');result.personal.configPresent=fs.existsSync(file);
  if(result.personal.configPresent){
   my=JSON.parse(fs.readFileSync(file,'utf8'));
   configuration();
   if(my&&typeof my==='object'){
    if(my.profile&&[my.profile.name,my.profile.email].every(value=>typeof value==='string'&&value.trim()&&!gaps.todo(value)))result.known.profile='configured';
    if(my.teamId===null)result.known.team='without-team';else if(typeof my.teamId==='string'&&my.teamId.trim()&&!gaps.todo(my.teamId))result.known.team='selected';
    if(['local','repository'].includes(my.storage?.mode))result.known.storage=my.storage.mode;
   }
   loadConfig(cwd,['master','my']);
  }
 }catch{result.issues.push('personal-config-invalid');return finish('invalid');}
 if(!result.personal.configPresent){
  configuration();
  if(hasMy){result.issues.push(branch==='my'?'personal-config-missing':'open-existing-personal-copy');return finish('incomplete');}
  result.issues.push('personal-copy-missing');return finish('missing');
 }
 let config;
 try{config=loadConfig(cwd);}catch{result.issues.push('selected-config-unavailable');return finish('incomplete');}
 result.connections.tasks=config.taskStores.filter(x=>x.enabled!==false).length;
 result.connections.code=config.codeStores.filter(x=>x.enabled!==false).length;
 if(branch!=='my'){result.issues.push('open-existing-personal-copy');return finish('outside-personal');}
 if(git('config','--local','--get','user.name')!==my.profile.name||git('config','--local','--get','user.email')!==my.profile.email)result.issues.push('local-profile-mismatch');
 const customHooks=git('config','--get','core.hooksPath');
 result.protection.hooks=!customHooks&&['pre-commit','pre-push'].every(name=>{
  try{
   const hook=git('rev-parse','--git-path','hooks/'+name);if(hook===null)return false;
   const file=path.resolve(cwd,hook);if(fs.lstatSync(file).isSymbolicLink())return false;
   fs.accessSync(file,fs.constants.X_OK);
   return fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n')===fs.readFileSync(inside(cwd,'.gigacode/hooks/'+name),'utf8').replace(/\r\n/g,'\n');
  }catch{return false;}
 });
 if(!result.protection.hooks)result.issues.push(customHooks?'custom-hooks-path':'local-hooks-missing');
 const push=git('config','--local','--get','branch.my.pushRemote'),upstream=git('rev-parse','--abbrev-ref','@{upstream}');
 let destinationMatches=push==='no_push';
 if(my.storage.mode==='repository'){
  const addresses=(...args)=>(git('remote','get-url',...args)||'').split(/\r?\n/).filter(Boolean);
  const own=addresses('--push','--all','mine');
  const common=[...addresses('--all','origin'),...addresses('--push','--all','origin')];
  const {identity,isolated}=require('../git/destination'),expected=identity(cwd,my.storage.repositoryUrl);
  destinationMatches=push==='mine'&&!!expected&&identity(cwd,git('remote','get-url','mine'))===expected&&own.every(address=>identity(cwd,address)===expected)&&isolated(cwd,own,common);
 }
 result.protection.push=upstream===null&&destinationMatches;
 if(!result.protection.push)result.issues.push('personal-push-mismatch');
 if(result.issues.length)return finish('incomplete');
 result.personalReady=true;return finish('ready');
}
module.exports={inspect};
if(require.main===module){
 const args=process.argv.slice(2);
 if(args.length){console.error('Использование: node tools/kit.js setup-status');process.exitCode=2;}
 else{const state=inspect(process.cwd());console.log(JSON.stringify(state,null,2));if(!state.personalReady)process.exitCode=1;}
}
