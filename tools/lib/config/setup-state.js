'use strict';
// Read-only application input. Export facts, never instructions, settings or raw errors.
const fs=require('node:fs'),path=require('node:path');
const {readGit,currentBranch,GitReadError,GIT_MAX_BUFFER}=require('../git/read');
const {inside}=require('../core/safe-path'),{loadConfig,loadMaster}=require('./config');
const {SETTINGS_FILE,clientBlocksOnlyEdit}=require('./gigacode-settings');
const {branchBase}=require('../git/branch-base');
const {releaseState,SKILL:UPDATE_SKILL}=require('../git/release-state');

function unstagedClientSettings(cwd,git){
 if(git('diff','--cached','--quiet','--',SETTINGS_FILE)!==''||git('diff','--quiet','--',SETTINGS_FILE)==='')return false;
 try{
  const file=inside(cwd,SETTINGS_FILE);
  return clientBlocksOnlyEdit({treeMode:git('ls-tree','HEAD','--',SETTINGS_FILE)?.split(' ')[0],stat:fs.lstatSync(file),cwd,file:SETTINGS_FILE,
   beforeText:git('show','HEAD:'+SETTINGS_FILE),afterText:fs.readFileSync(file,'utf8')});
 }catch(error){if(error instanceof GitReadError)throw error;return false;}
}
// Только отсутствие файла в дереве коммита подтверждает первую настройку.
function savedStorage(cwd,head){
 const entry=readGit(cwd,['ls-tree','-l',head,'--','config/my/config.json']);
 if(entry==='')return 'missing';
 const blob=entry?.match(/^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/);
 if(!blob)return 'unknown';
 // Берём размер сохранённого объекта, даже если рабочий файл уже изменился.
 const size=Number(blob[2]);
 if(!size||size>GIT_MAX_BUFFER)return 'unknown';
 const content=readGit(cwd,['cat-file','blob',blob[1]],{maxBuffer:size});
 if(!content)return 'unknown';
 try{
  const mode=JSON.parse(content)?.storage?.mode;
  return mode==='local'||mode==='repository'?mode:'unknown';
 }catch{return 'unknown';}
}
// В summary описываем состояние копии без содержимого профиля и сырых ошибок.
const UNFINISHED={
 missing:'Личная копия ещё не создана. Она будет храниться только на этом компьютере. Выберите команду или продолжите без команды.',
 invalid:'Личные настройки не прошли проверку. Готовность копии можно подтвердить только после повторной проверки.',
 incomplete:'Настройка личной копии не завершена.',
 'outside-personal':'Личный файл найден вне личной ветки. Ветки my в этой копии нет.'
};
function inspect(cwd,releaseGit){
 const result={version:1,personalReady:false,personal:{state:'unknown',configPresent:null,branch:'unknown'},known:{profile:'unknown',team:'unknown',storage:'unknown'},protection:{hooks:null,push:null},connections:{tasks:null,code:null,access:'not-checked'},configuration:{state:'unknown',files:[],missing:[]},release:null,issues:[],summary:[]};
 // Ошибка проверки профиля или ветки не мешает прочитать доступные метки.
 result.release=releaseState(cwd,releaseGit);
 try{return inspectCopy(cwd,result);}
 catch(error){
  if(!(error instanceof GitReadError))throw error;
  result.issues.push(error.issue);
  result.summary.push(error.message);
  return result;
 }
}
function inspectCopy(cwd,result){
 function git(...args){
  // Код 1 означает различие, отсутствие записи или отсутствие общего предка.
  const command=args[0];
  const absent=['config','show-ref','diff','merge-base'].includes(command)?[1]:[];
  const history=['log','diff-tree','merge-base'].includes(command);
  try{return readGit(cwd,args,{absent,maxBuffer:history?GIT_MAX_BUFFER:undefined});}
  catch(error){
   // У merge-base код 128 не отличает сбой чтения от отсутствия коммита.
   // HEAD уже проверен. В обоих вызовах второй параметр — прежний SHA или origin/master.
   if(command==='merge-base'&&error.issue==='git-unavailable'&&
      readGit(cwd,['rev-parse','--quiet','--verify',args[2]+'^{commit}'],{absent:[1],required:true})===null)return null;
   throw error;
  }
 }
 function finish(state,closing=UNFINISHED[state]){
  // Свежесть выпуска не влияет на готовность копии: это отдельный факт, а не причина отказа.
  // Готовая копия называет свой выпуск — установка и обновление должны отдавать одну и ту же версию.
  result.personal.state=state;
  if(state==='ready'){
   if(result.release.current)result.summary.push('Версия RocKit '+result.release.current+'.');
   else result.summary.push('Версия RocKit не определена: по меткам выпуска в истории копии назвать её не удалось.');
   result.summary.push('Личная копия уже настроена. Повторно создавать её не нужно.');
  }
  if(result.known.team==='without-team')result.summary.push('Выбор «без команды» уже сохранён.');
  if(result.known.team==='selected')result.summary.push('Команда уже выбрана в личных настройках.');
  if(result.known.storage==='local')result.summary.push('В настройках указано локальное хранение.');
  if(result.known.storage==='repository'&&state==='ready')result.summary.push('Для личной копии ранее настроен отдельный репозиторий.');
  if(state==='ready')result.summary.push(result.connections.tasks+result.connections.code||Object.keys(config.mcpNames).length?'Подключения объявлены. Доступ к системам ещё не проверен.':'Хранилища задач и кода не настроены. Запуск MCP не проверялся.');
  if(result.configuration.state==='incomplete')result.summary.push('В настройках остались незаполненные поля: '+result.configuration.missing.length+'. Личная готовность не означает завершённую настройку подключений.');
  if(closing)result.summary.push(closing);
  // Готовая копия уже назвала свою версию строкой выше: повторять её в анонсе нового выпуска
  // значит называть одно число двумя разными словами. Для неготовых состояний «открыт» остаётся.
  if(result.release.newer)result.summary.push('Доступен новый выпуск '+result.release.available+(state==='ready'?'':', открыт '+(result.release.current||'без метки'))+'. Что изменится и стоит ли обновляться — покажет скилл '+UPDATE_SKILL+'.');
  return result;
 }
 if(git('rev-parse','--is-inside-work-tree')!=='true'){
  result.issues.push('git-unavailable');
  result.summary.push('Откройте рабочую папку RocKit с доступным Git и повторите проверку.');
  return finish('unknown');
 }
 const branch=currentBranch(cwd);
 const head=readGit(cwd,['rev-parse','--quiet','--verify','HEAD^{commit}'],{absent:[1],required:true});
 if(head===null&&branch!=='my'){
  result.issues.push('branch-unavailable');
  result.summary.push(branch===null?'Откройте нужную ветку RocKit и повторите проверку.':'В открытой папке нет доступного коммита RocKit.');
  return finish('unknown');
 }
 result.personal.branch=branch==='my'?'personal':'other';
 const hasMy=branch==='my'||git('show-ref','--verify','--quiet','refs/heads/my')!==null;
 if(head&&(branch==='my'||!hasMy)&&unstagedClientSettings(cwd,git))result.summary.push('В .gigacode/settings.json изменились только блоки клиента: разрешения и список серверов доступа. Файл не подготовлен к коммиту.');
 try{loadMaster(cwd);}catch{
  result.issues.push('shared-config-unavailable');
  result.summary.push('Не удалось проверить общие настройки этой копии. Личную настройку менять пока нельзя.');
  return finish('unknown');
 }
 if(branch==='my'){
  if(head===null)result.issues.push('personal-history-missing');
  else{
   const {base,invalid}=branchBase(git,'my');
   const baseKnown=!invalid&&(base!==null||git('merge-base',head,'refs/remotes/origin/master')!==null);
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
 // Файл открытой ветки не описывает профиль в my. Не открываем его даже для проверки формата.
 if(branch!=='my'){
  configuration();
  let present;
  try{present=fs.existsSync(inside(cwd,'config/my/config.json'));}
  catch{present=null;}
  if(hasMy){
   if(result.configuration.state==='missing')result.configuration.state='unknown';
   result.issues.push('open-existing-personal-copy');
   return finish(present?'outside-personal':'incomplete','Личная ветка my уже есть. Сейчас открыта другая ветка. Профиль, защита Git и подключения личной копии ещё не проверены. Создавать копию заново не нужно.');
  }
  result.personal.configPresent=present;
  if(present===null){result.issues.push('outside-personal');return finish('unknown','Не удалось безопасно проверить путь личного файла вне ветки my.');}
  if(present){result.issues.push('outside-personal');return finish('outside-personal');}
  result.issues.push('personal-copy-missing');return finish('missing');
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
   // В прерванной установке адрес мог остаться пустым. Сначала определяем,
   // применим ли вообще прежний режим, затем проверяем обязательные поля.
   const storage=my?.storage;
   const legacyStorage=storage?.mode==='repository'||gaps.todo(storage?.mode)||gaps.todo(storage?.repositoryUrl);
   if(head&&legacyStorage){
    const saved=savedStorage(cwd,head);
    if(saved==='unknown'){
     result.issues.push('personal-storage-unavailable');
     result.summary.push('Не удалось проверить сохранённые настройки личной копии. Проверьте конфигурацию в последнем коммите перед изменением хранения.');
     return finish('unknown');
    }
    if(saved!=='repository'){
     result.issues.push('personal-storage-local-only');
     result.summary.push('Для новой личной копии доступно только локальное хранение. Проверьте настройки хранения и защиту от отправки.');
     return finish('incomplete');
    }
   }
   loadConfig(cwd,['master','my']);
  }
 }catch(error){
  if(error instanceof GitReadError)throw error;
  result.issues.push('personal-config-invalid');
  return finish('invalid');
 }
 if(!result.personal.configPresent){
  configuration();
  result.issues.push('personal-config-missing');
  return finish('incomplete','В личной ветке отсутствует файл настроек профиля.');
 }
 let config;
 try{config=loadConfig(cwd);}catch{result.issues.push('selected-config-unavailable');return finish('incomplete');}
 result.connections.tasks=config.taskStores.filter(x=>x.enabled!==false).length;
 result.connections.code=config.codeStores.filter(x=>x.enabled!==false).length;
 if(git('config','--local','--get','user.name')!==my.profile.name||git('config','--local','--get','user.email')!==my.profile.email)result.issues.push('local-profile-mismatch');
 const customHooks=git('config','--get','core.hooksPath');
 result.protection.hooks=!customHooks&&['pre-commit','pre-push'].every(name=>{
  try{
   const hook=readGit(cwd,['rev-parse','--git-path','hooks/'+name],{required:true});
   const file=path.resolve(cwd,hook);if(fs.lstatSync(file).isSymbolicLink())return false;
   fs.accessSync(file,fs.constants.X_OK);
   return fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n')===fs.readFileSync(inside(cwd,'.gigacode/hooks/'+name),'utf8').replace(/\r\n/g,'\n');
  }catch(error){if(error instanceof GitReadError)throw error;return false;}
 });
 if(!result.protection.hooks)result.issues.push(customHooks?'custom-hooks-path':'local-hooks-missing');
 const push=git('config','--local','--get','branch.my.pushRemote');
 const upstream=git('for-each-ref','--format=%(upstream)','refs/heads/my');
 let destinationMatches=push==='no_push';
 if(my.storage.mode==='repository'){
  const remotes=git('remote').split(/\r?\n/);
  const addresses=(...args)=>remotes.includes(args.at(-1))?git('remote','get-url',...args).split(/\r?\n/).filter(Boolean):[];
  const own=addresses('--push','--all','mine');
  const common=[...addresses('--all','origin'),...addresses('--push','--all','origin')];
  const {identity,isolated}=require('../git/destination'),options={reportErrors:true};
  const resolve=address=>identity(cwd,address,options),expected=resolve(my.storage.repositoryUrl);
  destinationMatches=push==='mine'&&!!expected&&own.length>0&&resolve(git('remote','get-url','mine'))===expected&&
   own.every(address=>resolve(address)===expected)&&isolated(cwd,own,common,options);
 }
 result.protection.push=upstream===''&&destinationMatches;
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
