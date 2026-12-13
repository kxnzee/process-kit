'use strict';
// Smoke скиллов проекта на реальной копии репозитория: каталог публичного CLI видит каждый
// SKILL.md с диска с корректной метаданной без тел инструкций, структурная проверка проходит,
// ни один проектный скилл не потерялся. Поведение каталога на синтетике проверяет tests/tools/skills.selftest.js.
const ctx=require('../fixture')(),{fs,path,assert,tmp,check}=ctx;
const {spawnSync}=require('node:child_process');
const {catalog}=require('../../tools/lib/entities/skills');
const call=args=>spawnSync(process.execPath,['tools/kit.js',...args],{cwd:tmp,encoding:'utf8'});
const PROJECT_SKILLS=['rk-create-action','rk-create-adapter','rk-create-process','rk-diagnose','rk-init','rk-install-local-mcp','rk-mentor','rk-promote-changes-master','rk-promote-changes-team','rk-run-action','rk-run-process'];
try{
 check('catalog matches every SKILL.md on disk with metadata only',()=>{
  const dirs=fs.readdirSync(path.join(tmp,'.gigacode/skills'),{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name).sort();
  const result=call(['skills']);assert.equal(result.status,0,result.stderr);
  const rows=JSON.parse(result.stdout);
  assert.deepEqual(rows.map(row=>row.name).sort(),dirs);
  assert.deepEqual(rows,catalog(tmp));
  for(const row of rows){
   assert.equal(row.file,`.gigacode/skills/${row.name}/SKILL.md`);
   assert.ok(row.description&&row.description.trim(),'пустое описание у '+row.name);
   assert.deepEqual(Object.keys(row).sort(),['description','file','name']);
   assert.ok(fs.existsSync(path.join(tmp,row.file)),row.file);
  }
 });
 check('every project skill is present and the structural skills check passes',()=>{
  const names=new Set(JSON.parse(call(['skills']).stdout).map(row=>row.name));
  for(const name of PROJECT_SKILLS)assert.ok(names.has(name),'в каталоге пропущен скилл '+name);
  const result=call(['check','--only','skills','--root',tmp,'--json']);
  assert.equal(result.status,0,result.stdout+result.stderr);
 });
}finally{ctx.close();}
