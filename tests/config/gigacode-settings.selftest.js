'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {LOCAL_BLOCKS,SETTINGS_FILE,clientOwnedOnly,clientBlocksShapeOk,clientBlocksShapeProblem,clientBlocksOnlyEdit,plainWorkingPath,worktreeModeMatchesTree}=require('../../tools/lib/config/gigacode-settings');
// Поставка: общий блок hooks плюс секции поставки в списке серверов доступа.
function supply(){return {mcpServers:{'rk-jira':{httpUrl:'https://supply.invalid/jira'},'rk-email':{command:'node'}},hooks:{Stop:[{hooks:[{type:'command',command:'node hook.cjs'}]}]},$version:4};}
const json=(value)=>JSON.stringify(value);
const written=base=>({...base,permissions:{allow:['read']}});
const cutSection=base=>{const value={...base,mcpServers:{...base.mcpServers}};delete value.mcpServers['rk-email'];return value;};
const rebound=base=>{const value={...base,mcpServers:{...base.mcpServers,['my-jira']:{httpUrl:'https://private.invalid/jira'}}};delete value.mcpServers['rk-jira'];return value;};
// Правка только блоков клиента: разрешения и список серверов доступа.
assert.equal(clientOwnedOnly(json(supply()),json(written(supply()))),true);
assert.equal(clientOwnedOnly(json(written(supply())),json(supply())),true);
assert.equal(clientOwnedOnly(json(supply()),json(cutSection(supply()))),true);
assert.equal(clientOwnedOnly(json(supply()),json(rebound(supply()))),true);
assert.equal(clientOwnedOnly(json(written(supply())),json({...cutSection(supply()),permissions:{deny:[]}})),true);
// Отступы и порядок полей общего содержимого не меняют решения.
assert.equal(clientOwnedOnly(JSON.stringify(supply(),null,2),json(written(supply()))),true);
// Затронут общий блок — правка уже не локальная, в том числе вместе с блоками клиента.
const sharedChanged={...supply(),hooks:{Stop:[{hooks:[{type:'command',command:'node other.cjs'}]}]}};
assert.equal(clientOwnedOnly(json(supply()),json(sharedChanged)),false);
assert.equal(clientOwnedOnly(json(supply()),json({...cutSection(supply()),$version:5})),false);
console.log('✓ правка блоков клиента в .gigacode/settings.json не считается изменением унаследованного файла');
// Без любого блока клиента в обеих версиях сравнение остаётся строгим, повреждённый JSON не сравнивается.
const noLocal={mcpServers:undefined,hooks:supply().hooks,$version:4};
assert.equal(clientOwnedOnly(json(noLocal),json({...noLocal,hooks:{}})),false);
assert.equal(clientOwnedOnly(json(supply()),'{ тут не JSON'),false);
assert.equal(clientOwnedOnly(null,json(supply())),false);
assert.deepEqual(LOCAL_BLOCKS,['permissions','mcpServers']);
console.log('✓ отсутствие блока клиента и повреждённый JSON не открывают льготу');
// Форма файла и путь до него — отдельное условие льготы: её проверяют все четыре потребителя.
const root=fs.mkdtempSync(path.join(os.tmpdir(),'rk-settings-shape-'));
const tempLink=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'rk-settings-link-')),'.gigacode');
try{
  fs.mkdirSync(path.join(root,'.gigacode'));
  const settingsPath=path.join(root,'.gigacode','settings.json');
  fs.writeFileSync(settingsPath,json(written(supply())));
  const stat=()=>fs.lstatSync(settingsPath);
  assert.equal(clientBlocksShapeOk({treeMode:'100644',stat:stat(),cwd:root,file:SETTINGS_FILE}),true);
  assert.equal(plainWorkingPath(root,SETTINGS_FILE),true);
  // Вызов без пути льготы не даёт: проверка пути не может держаться на договорённости вызывающих.
  assert.equal(clientBlocksShapeOk({treeMode:'100644',stat:stat()}),false);
  assert.equal(clientBlocksOnlyEdit({treeMode:'100644',stat:stat(),beforeText:json(supply()),afterText:json(written(supply()))}),false);
  // Режим исполнителя сверяется с деревом коммита одним общим помощником.
  assert.equal(worktreeModeMatchesTree(stat(),'100644'),true);
  assert.equal(worktreeModeMatchesTree(null,'100644'),false);
  fs.chmodSync(settingsPath,0o600);
  assert.equal(clientBlocksShapeOk({treeMode:'100755',stat:stat(),cwd:root,file:SETTINGS_FILE}),false,'режим исполнителя разошёлся с деревом коммита');
  assert.equal(clientBlocksShapeOk({treeMode:'100644',stat:stat(),cwd:root,file:SETTINGS_FILE}),true);
  // Правка только блоков клиента при рассогласованной форме остаётся без льготы.
  assert.equal(clientBlocksOnlyEdit({treeMode:'100755',stat:stat(),cwd:root,file:SETTINGS_FILE,beforeText:json(supply()),afterText:json(written(supply()))}),false);
  // Промежуточный компонент пути — не каталог.
  fs.writeFileSync(path.join(root,'file.txt'),'x');
  assert.equal(plainWorkingPath(root,'file.txt/settings.json'),false);
  // Вердикт о форме и «проверить не удалось» отдаются наружу разными ответами: план отвечает на них
  // разными исходами — «верни обычную форму» и «сначала прочти, потом решим».
  assert.equal(clientBlocksShapeProblem({treeMode:'100644',stat:stat(),cwd:root,file:SETTINGS_FILE}),null);
  assert.equal(clientBlocksShapeProblem({treeMode:'100755',stat:stat(),cwd:root,file:SETTINGS_FILE}),'shape','режим исполнителя разошёлся с деревом коммита');
  assert.equal(clientBlocksShapeProblem({treeMode:'120000',stat:stat(),cwd:root,file:SETTINGS_FILE}),'shape','в дереве коммита ссылка');
  assert.equal(clientBlocksShapeProblem({treeMode:'100644',stat:null,cwd:root,file:SETTINGS_FILE}),'unreadable','файл не прочитан — это не вердикт о форме');
  assert.equal(clientBlocksShapeProblem({treeMode:'100644',stat:fs.lstatSync(path.join(root,'file.txt')),cwd:root,file:'file.txt/settings.json'}),'shape');
  assert.equal(clientBlocksShapeProblem({treeMode:'100644',stat:stat(),cwd:root,file:'absent.json'}),'shape','нет записи в рабочем дереве');
  assert.equal(clientBlocksShapeOk({treeMode:'120000',stat:stat(),cwd:root,file:SETTINGS_FILE}),false);
  // Каталог-ссылка наружу: льготу получает только обычное дерево копии.
  let linked=false;
  try{fs.symlinkSync(path.join(root,'.gigacode'),tempLink,'dir');linked=fs.lstatSync(tempLink).isSymbolicLink();}
  catch(error){
    if(!['EPERM','ENOSYS','UNKNOWN'].includes(error.code))throw error;
    console.log('   пропуск: создание каталога-ссылки недоступно на этой системе');
  }
  if(linked){
    assert.equal(plainWorkingPath(path.dirname(tempLink),SETTINGS_FILE),false,'каталог-ссылка в пути не даёт льготы');
    assert.equal(clientBlocksShapeOk({treeMode:'100644',stat:stat(),cwd:path.dirname(tempLink),file:SETTINGS_FILE}),false);
    assert.equal(clientBlocksShapeProblem({treeMode:'100644',stat:stat(),cwd:path.dirname(tempLink),file:SETTINGS_FILE}),'shape');
  }
  else if(fs.existsSync(tempLink))console.log('   пропуск: система не различает ссылку в списке файлов');
  console.log('✓ форма файла и путь до него проверяются раньше, чем правка получит льготу');
}finally{
  for(const dir of [root,path.dirname(tempLink)])fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
