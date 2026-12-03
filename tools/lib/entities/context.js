'use strict';
const fs=require('node:fs'),{inside}=require('../core/safe-path'),{owner}=require('./process-model');
function contextFile(cwd,processName,ref){
 if(typeof ref!=='string')throw new Error('Нужен точный путь контекста');
 const file=ref.startsWith('context/')?ref:'context/'+ref;
 const match=file.match(/^context\/(master|team|my)\/([a-z0-9][a-z0-9-]*)\/CONTEXT\.md$/);
 if(!match||match[2]==='example')throw new Error('Неверный путь рабочего контекста: '+file);
 const level={master:0,team:1,my:2}[match[1]],caller=owner(processName);
 if(level>caller.level)throw new Error('Контекст нижнего уровня запрещён: '+file);
 if(level===1){const teamId=require('../config/config').loadConfig(cwd).teamId;if(!teamId||caller.level===1&&caller.team!==teamId)throw new Error('Контекст team не принадлежит выбранной команде');}
 if(!fs.statSync(inside(cwd,file),{throwIfNoEntry:false})?.isFile())throw new Error('Нет контекста '+file);return file;
}
function contextLevel(cwd,processName,level){
 require('./entities').levels([level],'requires.context');
 // Validate access even if this level has no topics yet.
 const caller=owner(processName),rank={master:0,team:1,my:2}[level];
 if(rank>caller.level)throw new Error('Контекст нижнего уровня запрещён: '+level);
 if(level==='team'){const id=require('../config/config').loadConfig(cwd).teamId;if(!id||caller.level===1&&caller.team!==id)throw new Error('Контекст team не принадлежит выбранной команде');}
 const dir=inside(cwd,'context/'+level);
 if(!fs.existsSync(dir))throw new Error('уровень контекста '+level+' не найден');
 // Тема без своего файла — отдельная ошибка: «уровня нет» и «тема пуста» лечатся по-разному,
 // а сырой ENOENT из statSync не говорил ни того, ни другого.
 return fs.readdirSync(dir,{withFileTypes:true}).filter(item=>item.name!=='example'&&item.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name))
  .map(item=>{
   const topic=`${level}/${item.name}`;
   if(!fs.statSync(inside(cwd,`context/${topic}/CONTEXT.md`),{throwIfNoEntry:false})?.isFile())throw new Error('в теме контекста '+topic+' нет файла CONTEXT.md');
   return contextFile(cwd,processName,`${topic}/CONTEXT.md`);
  });
}
const ROLE_ROW=/^\|\s*`([a-z][A-Za-z0-9]*)`\s*\|/;
// Подтверждением считается только начало графы «Чем подтверждено» с именем операции чтения списка
// полей: поиск маркера по всей строке засчитывал бы любое упоминание, и гейт деградировал бы молча.
const ROLE_PROOF=/^`?(?:listFields|get_fields)\b/;
// Инсталляция в теме подписана строкой «имя — адрес» перед своей таблицей. По этому адресу роль
// сверяется с выбранным подключением: подтверждение одной инсталляции не должно открывать гейт другой.
const INSTANCE_ROW=/^([a-z][a-z0-9-]*)\s*[—-]\s*`?(https?:\/\/[^`\s]+)`?\s*$/;
function roleRow(line){
 const match=line.match(ROLE_ROW);if(!match)return null;
 const cells=line.split('|').map(cell=>cell.trim());
 return {role:match[1],field:cells[2]||'',proof:cells[3]||''};
}
// Темы берутся только из объявленного requires.context: уровень даёт список его тем, явный путь — одну тему.
function contextTopics(cwd,processName,refs){
 const topics=[];
 for(const ref of refs){
  if(String(ref).includes('/')){topics.push(contextFile(cwd,processName,ref));continue;}
  topics.push(...contextLevel(cwd,processName,String(ref)));
 }
 return [...new Set(topics)];
}
function fieldRoles(cwd,refs,processName=null){
 if(!Array.isArray(refs)||!refs.length)throw new Error('requires.context не объявлен для запроса, который объявляет роли полей');
 const known=new Map();
 for(const file of contextTopics(cwd,processName,refs)){
  let instance=null;
  for(const line of fs.readFileSync(inside(cwd,file),'utf8').split(/\r?\n/)){
   const host=line.match(INSTANCE_ROW);if(host){instance={name:host[1],url:host[2]};continue;}
   const row=roleRow(line);if(!row)continue;
   const entry=known.get(row.role)||known.set(row.role,{rows:[]}).get(row.role);
   entry.rows.push({file,instance,field:row.field,proof:row.proof,confirmed:ROLE_PROOF.test(row.proof)&&!!row.field});
  }
 }
 return known;
}
function normalizeUrl(value){return String(value||'').trim().replace(/\/+$/,'').toLowerCase();}
// Роль подтверждается конкретной инсталляцией: строку таблицы заводят чтением списка полей той
// инсталляции, куда идёт выборка. Инсталляция выбирается явно (`fieldInstance` в записи) или по
// адресу `baseUrl`; если в теме инсталляции не подписаны вообще, привязки нет и проверять не по чему.
function bindInstance(rows,instance){
 if(!instance?.fieldInstance&&!instance?.baseUrl)return {bound:true};
 const wantedName=instance.fieldInstance?String(instance.fieldInstance).trim().toLowerCase():null;
 const wantedUrl=instance.baseUrl?normalizeUrl(instance.baseUrl):null;
 const matches=row=>row.instance&&(wantedName&&row.instance.name.toLowerCase()===wantedName||wantedUrl&&normalizeUrl(row.instance.url)===wantedUrl);
 return {bound:rows.some(matches),hosts:[...new Set(rows.map(row=>row.instance?.name).filter(Boolean))]};
}
function requireFieldRoles(cwd,roles,refs,{processName=null,instance=null}={}){
 const known=fieldRoles(cwd,refs,processName),absent=[],unconfirmed=[],foreign=[];
 for(const role of roles){
  const entry=known.get(role);
  if(!entry){absent.push(role);continue;}
  const good=entry.rows.filter(row=>row.confirmed);
  if(!good.length){unconfirmed.push(role);continue;}
  const bind=bindInstance(good,instance);
  if(bind.bound)continue;
  foreign.push({role,hosts:bind.hosts});
 }
 const hosts=knownHosts(known,roles);
 if(absent.length)throw new Error('роли полей '+absent.join(', ')+' не найдены в таблицах «Роль | Поле | Чем подтверждено» тем контекста '+refs.join('/')+': заведите такую строку');
 if(unconfirmed.length)throw new Error('роли полей '+unconfirmed.join(', ')+' не подтверждены чтением списка полей: в графе «Чем подтверждено» нужны `listFields` или `get_fields` с датой, а графа «Поле» не может быть пустой');
 if(foreign.length)throw new Error('роли полей '+foreign.map(item=>item.role+' (подтверждена для: '+(item.hosts.join(', ')||'инсталляция в теме не подписана')+')').join(', ')+' не подтверждены для выбранной инсталляции '+(instance.fieldInstance||instance.baseUrl)+': строку таблицы заводят чтением той инсталляции, куда идёт выборка'+(hosts?' ; известные инсталляции темы: '+hosts:''));
 return known;
}
function knownHosts(known,roles){
 const hosts=new Set();
 for(const role of roles)for(const row of known.get(role)?.rows||[])if(row.instance?.name)hosts.add(row.instance.name);
 return [...hosts].join(', ');
}
module.exports={contextFile,contextLevel,fieldRoles,requireFieldRoles};
