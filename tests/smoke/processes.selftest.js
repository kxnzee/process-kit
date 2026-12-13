'use strict';
// Smoke опубликованных процессов общих уровней: каждый мастер-процесс из каталога заводится обычным
// start (без definitionTest, т.е. сквозь фактическую проверку публикации) и доезжает до конца
// на demo-фикстурах процесса. Командные и личные процессы здесь не запускаются: их объём доступа
// зависит от настройки рабочего места. Ветки, контракты и обряд публикации проверяют deep-тесты.
const ctx=require('../fixture')(),{fs,path,assert,tmp,write,check}=ctx;
const {execFileSync}=require('node:child_process');
const {executeRoute}=require('../processes/publication-helpers');
const codeFirst=card=>card.targets[0];
const infoPovodParams=()=>({...JSON.parse(fs.readFileSync(path.join(tmp,'processes/info-povod/fixture.json'),'utf8')).parameters,methodologyCheck:'no',methodologyUrl:'https://example.invalid/methodology'});
try{
 // Мастер-процессы заводятся на личной рабочей копии без командного объёма: ветка my и teamId=null.
 execFileSync('git',['init','-b','my'],{cwd:tmp,stdio:'ignore'});
 write('config/my/config.json',JSON.stringify({schemaVersion:2,teamId:null,profile:{name:'Test',email:'test@example.invalid'},storage:{mode:'local'},taskStores:[],codeStores:[],defaults:{},preferences:{}}));
 const cases=[
  {title:'example',slug:'смоук-письмо',spec:{process:'example',mode:'local',params:{to:'test@example.invalid',subject:'Статус'},inputText:'Завершили 12 задач DEMO-42.'}},
  {title:'gmi-cluster-report',slug:'смоук-кластер',spec:{process:'gmi-cluster-report',mode:'demo',params:{runDate:'17.11.2026',demo:true,methodologyCheck:'no'}},
   choose:card=>card.decisionMode==='code'?card.targets[0]:card.step==='mail-gate'?'mail-off':'render-html',
   finishName:card=>card.lastArtifact==='report-page-html'?'отчёт-кластера.html':'отчёт-кластера.md'},
  {title:'info-povod',slug:'смоук-поводы',spec:{process:'info-povod',mode:'demo',params:{dataFile:'processes/info-povod/fixture.json',...infoPovodParams()}}},
  {title:'sdd-stories-report',slug:'смоук-сдд',spec:{process:'sdd-stories-report',mode:'demo',params:{dataFile:'processes/sdd-stories-report/fixture.json',wantsMail:false}}},
  {title:'validation-cr',slug:'смоук-кр',spec:{process:'validation-cr',mode:'demo',params:{project:'DEMO',runDate:'2026-11-19',dataFile:'processes/validation-cr/fixture.json'}},
   choose:card=>card.decisionMode==='code'||card.step==='review-selection'?codeFirst(card):'check-fields',
   finishName:()=>'отчёт-cr.html'}
 ];
 for(const item of cases)check(`${item.title}: ordinary start on the published definition completes on fixture data`,()=>{
  const {output,resultFile}=executeRoute(tmp,{...item.spec,slug:item.slug},{choose:item.choose,finishName:item.finishName});
  assert.ok(fs.existsSync(resultFile),resultFile);
  const summary=fs.readFileSync(path.join(tmp,'outputs',output,'итог.md'),'utf8');
  assert.ok(summary.includes('# '),output);
  if(item.spec.mode==='demo')assert.ok(summary.includes('пробный прогон'),summary);
 });
}finally{ctx.close();}
