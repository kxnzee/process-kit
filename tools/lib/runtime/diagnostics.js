'use strict';
// Export a limited, allowlisted view of a run. Never copy input, parameters or raw errors.
const fs=require('node:fs');
const {inside}=require('../core/safe-path'),{validRunFolderName,gitRevision}=require('../core/paths');
const NAME=/^[a-z0-9][a-z0-9-]*$/;
function identifier(value){return typeof value==='string'&&NAME.test(value)&&value.length<=100?value:'не определено';}
function timestamp(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)?value:'не определено';}
function revision(value){return typeof value==='string'&&/^[a-f0-9]{40,64}$/i.test(value)?value:'не определён';}
function dirty(value){return value===true?'есть':value===false?'нет':'не определены';}
function category(reason){
 if(typeof reason!=='string')return 'нет сохранённой причины';
 const rules=[
  [/Изменён вход|Изменён сохранённый шаг|Изменены параметры|Изменён результат|Изменён состав зависимостей|Нарушена согласованность/i,'нарушена целостность данных запуска'],
  [/ECONN|ETIMEDOUT|timeout|тайм.?аут|недоступ|не удалось подключ|отказано в доступе|403|401/i,'источник или подключение недоступны'],
  [/ENOENT|не найден|не найдено|нет файла|отсутствует файл/i,'не найден необходимый файл или ресурс'],
  [/контракт|схем|формат|JSON|неверн|нужен|отсутствует|не совпада/i,'ошибка входных данных или проверки результата'],
 ];
 return rules.find(([pattern])=>pattern.test(reason))?.[1]||'не определена по сохранённым данным';
}
// Факты выбранного запуска одной сборкой: их читает и диагностический файл, и снимок копии для обратной связи.
function facts(cwd,output){
 if(!validRunFolderName(output))throw new Error('Укажите точное имя папки запуска');
 const folder=inside(cwd,'outputs/'+output),dir=inside(folder,'.run');
 if(!fs.statSync(dir,{throwIfNoEntry:false})?.isDirectory())throw new Error('Журнал выбранного запуска не найден');
 let state={},stateIssue=null;try{state=JSON.parse(fs.readFileSync(inside(dir,'state.json'),'utf8'));if(!state||typeof state!=='object'||Array.isArray(state))throw Error();}catch{state={};stateIssue='состояние отсутствует или повреждено';}
 let consistency=null;try{const verified=require('./run-storage').verify(dir);if(state.schemaVersion===2&&!verified)consistency='отсутствует контрольная запись';}catch{consistency='состояние и журнал не согласованы';}
 let events=[],traceIssue=null;try{
  const data=fs.readFileSync(inside(dir,'trace.jsonl'),'utf8');
  for(const line of data.split('\n').filter(Boolean)){try{const item=JSON.parse(line);if(item&&typeof item==='object')events.push(item);}catch{traceIssue='есть повреждённые записи';}}
 }catch{traceIssue='история событий отсутствует или недоступна';}
 const current=gitRevision(cwd),original=state.identity?.sourceRevision;
 const processName=identifier(state.identity?.process),snapshot=state.identity?.files?.[`processes/${processName}/PROCESS.md`];
 const processHash=typeof snapshot==='string'&&/^[a-f0-9]{64}$/.test(snapshot)?snapshot:'не определён';
 const status=['running','failed','completed'].includes(state.status)?state.status:'не определён';
 const mode=['live','local','demo'].includes(state.identity?.mode)?state.identity.mode:'не определён';
 const allowed=new Set(['started','step_started','step_completed','branch_decision','process_entered','process_left','finished','step_retry_authorized']);
 const head=['# Диагностика запуска','',`Создано: ${new Date().toISOString()}`,`Процесс: ${processName}`,`Отпечаток описания процесса при запуске: ${processHash}`,`Режим: ${mode}`,`Статус: ${status}`,`Текущий процесс: ${identifier(state.cursorProcess)}`,`Текущий шаг: ${identifier(state.pending?.step||state.next_step)}`,`Последний завершённый шаг: ${identifier(state.last_step_name)}`,`Категория сбоя: ${category(state.failure?.reason)}`,`Обновлено: ${timestamp(state.updated)}`,`Версия Node.js: ${process.version}`,`Коммит при старте: ${revision(original?.commit)}`,`Локальные изменения при старте: ${dirty(original?.dirty)}`,`Коммит текущей рабочей копии: ${revision(current.commit)}`,`Текущие локальные изменения: ${dirty(current.dirty)}`,'Для старых запусков исходная ревизия могла не сохраняться. Git-факты не заменяют файловый Snapshot.',...(stateIssue?[`Состояние: ${stateIssue}`]:[]),...(traceIssue?[`История: ${traceIssue}`]:[]),...(consistency?[`Целостность: ${consistency}`]:[])];
 const safeEvents=events.filter(e=>allowed.has(e.type));
 const eventLines=safeEvents.length?safeEvents.map(e=>`- ${timestamp(e.ts)} | ${e.type} | процесс: ${identifier(e.process)} | шаг: ${identifier(e.step)}`):['Подходящих записей нет.'];
 // Разрешённые события отдаются и разбором, и снимком копии: счётчики считает код, а не пересказ агента.
 return {status,folder,head,eventLines,events:safeEvents,count:safeEvents.length};
}
// Строки отчёта, описывающие момент чтения, а не момент прогона: «Создано:» — время вызова, версия
// Node и оговорка про Git-факты относятся к читающей машине. Их печатает report(), а потребитель
// снимка копии обязан их отсечь — иначе время чтения прочитают как момент сбоя. Список объявлен
// здесь, потому что производителю виднее форма своих строк: правка формулировки не должна молча
// возвращать эти строки в опубликованный комментарий.
const READ_TIME_PREFIXES=['# ','Создано:','Версия Node.js:','Для старых запусков'];
const NOTE=['','## Для разработчика','Сопоставьте события с определением процесса и версией реализации. Категория сбоя приблизительная, это не установленная причина. Данных может быть недостаточно для воспроизведения.','В отчёт не включены исходные данные, параметры, содержимое результатов, сырые ошибки и переписка. Проверьте отчёт перед передачей.','',''];
function report(cwd,output){
 const {status,folder,head,eventLines,count}=facts(cwd,output);
 const bytes=[...head,'','## События',...eventLines,...NOTE].join('\n');let target;
 for(let i=1;i<=999;i++){const name=i===1?'диагностика.md':`диагностика-${i}.md`;target=inside(folder,name);try{fs.writeFileSync(target,bytes,{flag:'wx',mode:0o600});return {reportFile:target,status,events:count};}catch(error){if(error.code!=='EEXIST')throw error;}}
 throw new Error('Не удалось выбрать свободное имя диагностического файла');
}
module.exports={facts,report,category,READ_TIME_PREFIXES};
