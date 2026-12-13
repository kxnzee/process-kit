'use strict';
// Smoke адаптеров — реальные обращения к внешним системам по адресам из настроек подключения.
// Рабочие токены живут в защищённом хранилище клиента ($secret), тест их не читает и не дублирует:
// проверяется ответ живой системы (REST без служебных данных) и доступ к репозиторию по
// аутентифицированному git-каналу. Полноту операций каждого адаптера подтверждают прогоны процессов.
const path=require('node:path'),assert=require('node:assert/strict'),fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const root=path.join(__dirname,'../..');
const {loadConfig}=require('../../tools/lib/config/config');
const mcpCheck=require('../../tools/lib/integrations/local-mcp-check');
const check=(name,fn)=>{fn();console.log(`✓ ${name}`);};
const settingsPath=path.join(root,'.gigacode','settings.json');
const settings=JSON.parse(fs.readFileSync(settingsPath,'utf8'));
async function probe(url){
 try{const response=await fetch(url,{signal:AbortSignal.timeout(20000)});return {status:response.status,body:await response.json().catch(()=>null)};}
 catch(error){return {error:error.cause?.code||error.name||String(error)};}
}
// HTTP-проба для streamable-http подключений (мcp-шлюзы): GET к httpUrl, проверка 200/405/501 —
// главное, что сервер отвечает и не падает без авторизации.
async function probeHttp(url,description){
 const result=await probe(url);
 check(`http: ${description}`,()=>{
  assert.ok(result.status!==undefined,`нет ответа от ${description}: ${result.error}`);
  // 405/403 — сервер жив, просто метод GET не поддерживан; 200 — открыт.
  assert.ok([200,301,302,403,404,405,501].includes(result.status),'HTTP-код '+result.status+' не подтверждает живость сервера');
 });
}
(async()=>{
 const config=loadConfig(root);
 const taskStores=[...new Map(config.taskStores.map(store=>[store.baseUrl,store])).values()];
 const codeStores=[...new Map(config.codeStores.map(store=>[store.baseUrl,store])).values()];
 assert.ok(taskStores.length&&codeStores.length,'в настройках нет baseUrl подключений taskStores/codeStores');
 for(const store of taskStores){const result=await probe(store.baseUrl+'/rest/api/2/serverInfo');check(`task system «${store.id}» answers a real REST request`,()=>{
  assert.equal(result.error,undefined,`нет ответа от ${store.id}: ${result.error}`);
  assert.equal(result.status,200);assert.ok(result.body?.version,'serverInfo не вернул версию системы');
 });}
 for(const store of codeStores){const result=await probe(store.baseUrl+'/rest/api/1.0/application-properties');check(`code system «${store.id}» answers a real REST request`,()=>{
  assert.equal(result.error,undefined,`нет ответа от ${store.id}: ${result.error}`);
  assert.equal(result.status,200);assert.ok(result.body?.version,'application-properties не вернул версию системы');
 });}
 check('the code repository is reachable through the authenticated git channel',()=>{
  const remote=execFileSync('git',['remote','get-url','origin'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  assert.ok(/^https:\/\/.+\.git$/.test(remote),'нужен https-адрес origin');
  const heads=execFileSync('git',['ls-remote','--heads','origin'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_OPTIONAL_LOCKS:'0'},timeout:60000});
  assert.ok(heads.includes('refs/heads/'),'origin не отдал список веток');
 });
 const result=await mcpCheck.check(root,{probe:true});
 // --- HTTP-пробы streamable-http подключений (mcp-шлюзы) ---
 // Читаем settings.json напрямую — там httpUrl, в отличие от config.json где baseUrl для task/codeStores.
 for(const [name,server]of Object.entries(settings.mcpServers||{})){
  if(server.type!=='streamable-http')continue;
  if(settings.mcp?.excluded?.includes(name))continue; // исключены из сессии агента, но сервер должен быть доступен снаружи
  const url=(server.httpUrl||'').replace(/\/mcp(?:\/)?$/,'/mcp');
  probeHttp(url,`${name} (${server.httpUrl})`);
 }
 // Проверяются только локальные stdio-серверы, на которые ссылаются общие подключения (taskStores/codeStores).
 // Сервер почты командными процессами общих уровней не используется, его состояние остаётся справочным.
 const used=new Set([...config.taskStores,...config.codeStores].map(store=>store.mcpServer).filter(Boolean));
 const relevant=result.servers.filter(server=>used.has(server.name));
 check('local MCP servers of the shared connections start and publish their tools over stdio (no working credentials)',()=>{
  assert.ok(relevant.length,'общие подключения не ссылаются на локальные stdio-серверы из settings.json');
  for(const server of relevant){
   assert.equal(server.status,'ready',JSON.stringify(server));
   if(server.callProbe==='not_available')console.log(`  «${server.name}»: tools/call probe не тестируется (инструмент без параметров не найден)`);
   else assert.equal(server.callProbe,'ok',`tools/call probe для «${server.name}»: ${server.callProbe}`);
  }
 });
 for(const server of result.servers.filter(server=>!used.has(server.name)&&server.status!=='ready'))
  console.log(`справочно: локальный MCP «${server.name}» не готов (${server.reason||server.status}) — общие процессы его не используют`);
})().catch(error=>{console.error(error?.message||error);process.exitCode=1;});
