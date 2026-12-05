'use strict';
const assert=require('node:assert/strict');
const {LOCAL_BLOCKS,clientOwnedOnly}=require('../../tools/lib/config/gigacode-settings');
// Поставка: общий блок hooks плюс секции поставки в списке серверов доступа.
function supply(){return {mcpServers:{'rk-jira':{httpUrl:'https://supply.invalid/jira'},'rk-email':{command:'node'}},hooks:{Stop:[{hooks:[{type:'command',command:'node hook.cjs'}]}]},$version:4};}
const json=(value)=>JSON.stringify(value);
const written=base=>({...base,permissions:{allow:['read']}});
const cutSection=base=>{const value={...base,mcpServers:{...base.mcpServers}};delete value.mcpServers['rk-email'];return value;};
const rebound=base=>{const value={...base,mcpServers:{...base.mcpServers,['my-jira']:{httpUrl:'https://private.invalid/jira'}}};delete value.mcpServers['rk-jira'];return value;};
// Правка только локальных блоков клиента: разрешения и список серверов доступа.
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
console.log('✓ правка локальных блоков .gigacode/settings.json не считается изменением унаследованного файла');
// Без любого локального блока в обеих версиях сравнение остаётся строгим, повреждённый JSON не сравнивается.
const noLocal={mcpServers:undefined,hooks:supply().hooks,$version:4};
assert.equal(clientOwnedOnly(json(noLocal),json({...noLocal,hooks:{}})),false);
assert.equal(clientOwnedOnly(json(supply()),'{ тут не JSON'),false);
assert.equal(clientOwnedOnly(null,json(supply())),false);
assert.deepEqual(LOCAL_BLOCKS,['permissions','mcpServers']);
console.log('✓ отсутствие локального блока и повреждённый JSON не открывают льготу');
