'use strict';
const ctx=require('../fixture')({prefix:'pk git лимиты '}),{fs,path,assert,tmp,source,write,check}=ctx;
const {spawnSync}=require('node:child_process');
try{
 check('каждый вызов git уходит с таймаутом и пределом вывода, ветка читается один раз за проход',()=>{
  // Подмена пишется до загрузки правил: она видит опции реальных вызовов, а не текст исходника.
  write('git-spy.js',"const cp=require('child_process'),fs=require('fs'),log=process.env.PK_GIT_LOG;\ncp.execFileSync=function(command,args,options){if(command==='git'&&log)fs.appendFileSync(log,JSON.stringify({argv:[...args].join(' '),timeout:options&&options.timeout,maxBuffer:options&&options.maxBuffer})+'\\n');return '';};\n");
  const log=path.join(tmp,'git-calls.jsonl');
  fs.rmSync(log,{force:true});
  const result=spawnSync(process.execPath,['--require',path.join(tmp,'git-spy.js'),path.join(source,'tools/lib/validation/validate.js'),'--root',tmp,'--json'],{encoding:'utf8',env:{...process.env,PK_GIT_LOG:log}});
  JSON.parse(result.stdout);
  const rows=fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(rows.length>0,'правила ни разу не вызвали git: тест ничего не проверяет');
  for(const row of rows)assert.ok(Number.isInteger(row.timeout)&&row.timeout>0&&Number.isInteger(row.maxBuffer)&&row.maxBuffer>0,`вызов git без лимитов: ${JSON.stringify(row)}`);
  const branch=rows.filter(row=>row.argv==='rev-parse --abbrev-ref HEAD');
  assert.equal(branch.length,1,`ветка прочитана ${branch.length} раз за проход: ${[...new Set(rows.map(row=>row.argv))].join(' | ')}`);
 });
}finally{ctx.close();}
