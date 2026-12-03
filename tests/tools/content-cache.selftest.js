'use strict';
const ctx=require('../fixture')({prefix:'pk content cache '}),{fs,path,assert,tmp,source,write,check}=ctx;
const {spawnSync}=require('node:child_process');
try{
 check('правила «секреты» и «имена серверов» читают файл проверяемого дерева один раз за проход',()=>{
  // Подмена до загрузки правил: считаются реальные чтения, а не число обходов в исходнике.
  write('read-spy.js',[
   "const fs=require('fs'),orig=fs.readFileSync;",
   "fs.readFileSync=function(p,...rest){if(typeof p==='string'&&process.env.PK_READ_LOG)fs.appendFileSync(process.env.PK_READ_LOG,JSON.stringify(p)+'\\n');return orig.call(fs,p,...rest);};",
   ""
  ].join('\n'));
  // .txt под .gigacode/references читают именно эти два правила: правило инструкций берёт только .md.
  write('.gigacode/references/probe.txt','Обычный текст: ни имён серверов, ни значений доступа.\n');
  const log=path.join(tmp,'reads.jsonl');
  fs.rmSync(log,{force:true});
  const result=spawnSync(process.execPath,['--require',path.join(tmp,'read-spy.js'),path.join(source,'tools/lib/validation/validate.js'),'--root',tmp,'--json'],{encoding:'utf8',env:{...process.env,PK_READ_LOG:log}});
  JSON.parse(result.stdout);
  const rows=fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).map(name=>name.split(path.sep).join('/'));
  const hits=rows.filter(name=>name.endsWith('.gigacode/references/probe.txt'));
  assert.equal(hits.length,1,'файл прочитан ' + hits.length + ' раз за проход: правила перечитывают дерево');
 });
}finally{ctx.close();}
