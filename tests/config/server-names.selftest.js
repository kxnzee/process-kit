'use strict';
const c=require('../fixture')(),{tmp,write,fs,path,assert,check,validate}=c;
try{
 check('MCP-010: a literal server name in a definition is a warning, not a blocker',()=>{
  write('adapters/example/ADAPTER.md',['# Адаптер: пример','','MCP-сервер: поставка набора.','','## Операции','','Имена строятся от `mcpServer`: `mcp__rk-jira__search_issues`.','','## Пробный прогон','','Без сети.'].join('\n'));
  write('adapters/example/'+'PROBE.md','Запрос: `select:mcp__rk-jira__get_issues`');
  validate(['--only','servers'],true,'adapters/example/PROBE.md');
 });
 check('MCP-011: the installation skill may name the sections a person creates by hand',()=>{
  write('.gigacode/skills/rk-install-local-mcp/SKILL.md','---\nname: rk-install-local-mcp\ndescription: Установка\n---\n\nВ `.gigacode/settings.json` должны быть секции `rk-jira` и `rk-email`.\n');
  validate(['--only','servers'],true);
  const output=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(!output.issues.some(item=>item.file.includes('rk-install-local-mcp')),JSON.stringify(output.issues));
 });
 check('MCP-012: a skill name that only looks like a server name is not a finding',()=>{
  write('.gigacode/skills/rk-mentor/SKILL.md','---\nname: rk-mentor\ndescription: Знакомство\n---\n\nСкилл rk-mentor не называет сервер.\n');
  const output=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(!output.issues.some(item=>item.file.includes('rk-mentor')),JSON.stringify(output.issues));
 });
 check('MCP-013: the vocabulary is the supply catalog, not every section of this machine',()=>{
  // Секция этой машины, которой нет ни в defaultServer, ни в mcpNames. Пока такие имена входили в
  // словарь, одно и то же определение предупреждало на одной машине и молчало на другой — а имя
  // вида «wiki» срабатывало на каждом упоминании термина в общих файлах.
  const file=path.join(tmp,'.gigacode/settings.json');
  const settings=JSON.parse(fs.readFileSync(file,'utf8'));
  settings.mcpServers.wiki={httpUrl:'https://wiki.example.invalid/mcp'};
  fs.writeFileSync(file,JSON.stringify(settings,null,2));
  write('adapters/edge/ADAPTER.md','# Адаптер: край\n\nwiki — предметный термин, а не поднятый сервер.\n\n## Операции\n\nБез обращений к системам.\n');
  const plain=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(!plain.issues.some(item=>item.msg.includes('«wiki»')),JSON.stringify(plain.issues));
  // Форма вызова остаётся однозначной: её правило ловит независимо от словаря.
  write('adapters/edge/CALL.md','Запрос: `mcp__wiki__read_page`');
  const call=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(call.issues.some(item=>item.file==='adapters/edge/CALL.md'&&item.msg.includes('wiki')),JSON.stringify(call.issues));
 });
 check('MCP-014: a personal binding value is not vocabulary either',()=>{
  // Значение личной карты привязок — то же свойство машины, что и секция клиента: поднятый сервер
  // вида `meta` предупреждал на каждом упоминании предметного слова в контрактах процессов, и
  // одно определение шумело только у того, у кого сервер называется так же.
  write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Fixture User',email:'fixture@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{},mcpNames:{'jira-sigma-alias':'wiki'}}));
  write('adapters/edge/WORD.md','# Адаптер: слово\n\nwiki — раздел отчёта, а не поднятый сервер.\n\n## Операции\n\nБез обращений к системам.\n');
  const plain=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(!plain.issues.some(item=>item.file==='adapters/edge/WORD.md'),JSON.stringify(plain.issues));
  // Связь с вызовом остаётся однозначной и ловится независимо от словаря и от уровня настроек.
  write('adapters/edge/CALL2.md','Запрос: `mcp__wiki__read_page`');
  const call=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  assert.ok(call.issues.some(item=>item.file==='adapters/edge/CALL2.md'&&item.msg.includes('wiki')),JSON.stringify(call.issues));
 });
 check('MCP-015: repeated mentions of one server name give one finding with a counter',()=>{
  // Литерал одного сервера в десятке строк одного файла — одна находка со счётчиком: раньше он
  // множил однородные предупреждения и прятал за собой прочие находки.
  write('adapters/edge/MANY.md','# Адаптер: много\n\nmcpServer: rk-jira\n\n## Операции\n\n- rk-jira searchIssues\n- rk-jira getIssues\n');
  const many=JSON.parse(require('node:child_process').execFileSync(process.execPath,[path.join(c.source,'tools/lib/validation/validate.js'),'--root',tmp,'--json','--only','servers'],{encoding:'utf8'}));
  const found=many.issues.filter(item=>item.file==='adapters/edge/MANY.md');
  assert.equal(found.length,1,JSON.stringify(found));
  assert.ok(/упоминаний 3/.test(found[0].msg),found[0].msg);
 });
}finally{c.close();}
