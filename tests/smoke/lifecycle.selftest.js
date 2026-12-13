'use strict';
// Smoke жизненного цикла: все опубликованные процессы имеют актуальный publication.json со статусом
// «published», дайджесты файлов в receipt совпадают с дисковыми, и процесс валидируется через
// admitPublished без ошибок. Это проверяет, что процесс не просто лежит на диске, но и готов
// к запуску (а не «validated» или «tested» — такие статусы означают незавершённый обряд).
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {admitPublished,validReceipt,current}=require('../../tools/lib/entities/process-release');
const root=path.join(__dirname,'../..');
const check=(name,fn)=>{fn();console.log(`✓ ${name}`);};
(async()=>{
 const published=[];
 const processDir=path.join(root,'processes');
 for(const name of fs.readdirSync(processDir)){
  const pub=path.join(processDir,name,'publication.json');
  if(!fs.existsSync(pub))continue;
  const receipt=JSON.parse(fs.readFileSync(pub,'utf8'));
  if(receipt.status==='published')published.push({name,receipt,file:pub});
 }
 assert.ok(published.length,'не найдено процессов со статусом published в publication.json');
 for(const item of published){
  check(`process «${item.name}»: publication.json имеет статус published и актуальные дайджесты`,()=>{
   assert.ok(validReceipt(item.receipt,item.name),'publication.json не проходит валидацию схемы');
   assert.ok(current(root,item.receipt,item.name),'дайджесты файлов в publication.json не совпадают с дисковыми');
  });
  check(`process «${item.name}»: admitPublished проходит без ошибок`,()=>{
   admitPublished(root,item.name);
  });
 }
})().catch(error=>{console.error(error?.message||error);process.exitCode=1;});
