#!/usr/bin/env node
'use strict';
// The only public CLI. Libraries under lib/ are not agent-facing tools.
const path=require('node:path'),{spawnSync}=require('node:child_process');

const readOnly={scope:'read-only',writes:[]};
const definitionCode={scope:'definition-code',writes:[]};
const localWrite=(...writes)=>({scope:'local-write',writes});
const runProgress=localWrite('outputs/<запуск>/.run/','outputs/<запуск>/итог.md');
const runHistory=localWrite(...runProgress.writes,'.history/runs.jsonl');
const runResult=localWrite(...runHistory.writes,'outputs/<запуск>/<результат>');
const publication=localWrite('processes/<имя>/publication.json','.history/publication-locks/');
const settingsMigration=localWrite('config/<уровень>/processes/<имя>.json','processes/<имя>/config/<уровень>.json','.history/process-settings-migrations/');

const runOperations={
 start:localWrite(...runHistory.writes,'.history/start-requests/'),
 next:definitionCode,
 choose:runProgress,
 recover:runHistory,
 retry:runProgress,
 execute:runHistory,
 begin:runProgress,
 save:runProgress,
 enter:runProgress,
 leave:runProgress,
 finish:runResult,
 publish:runResult,
 fail:runHistory,
 diagnose:localWrite('outputs/<запуск>/диагностика*.md')
};
const definitionOperations={
 scaffold:localWrite('processes/<имя>/PROCESS.md'),
 inspect:readOnly,
 validate:publication,
 test:publication,
 publish:publication,
 status:definitionCode
};
const configOperations={
 '--json':readOnly,
 '--process':readOnly,
 '--migrate-process-settings':readOnly,
 '--migrate-process-settings --apply':settingsMigration,
 '--rollback-process-settings':settingsMigration
};
const accessOperations={survey:readOnly,plan:readOnly,status:readOnly};

const commands={
 'mcp-check':{file:'lib/integrations/local-mcp-check.js',usage:'[--probe] [--list <файл>] [--secrets <файл>]',purpose:'Проверить файлы локальных MCP; --probe проверяет stdio без рабочих доступов; --list и --secrets читают сохранённый вывод клиента',scope:'local-execution',writes:[]},
 definition:{file:'lib/entities/process-release.js',usage:`<${Object.keys(definitionOperations).join('|')}> <spec.json>|--stdin|--process <имя>\n                Для inspect — [--level <уровень>] [--team <код>]. Для test/publish по прогонам — --output <прогон> (повторяемый), ожидания expect передаются в JSON.`,purpose:'Создать каркас процесса, прочитать факты, проверить и допустить версию',scope:'local-write',operations:definitionOperations,scopeNote:'scaffold: новый PROCESS.md в области текущей ветки; inspect: read-only; status: глубокая проверка с загрузкой кода; validate/test/publish: локальная запись и загрузка кода'},
 action:{file:'lib/actions/invoke.js',usage:'<spec.json>|--stdin',purpose:'Выполнить локальный экшен без создания процесса',...localWrite('outputs/<запуск>/<результат>','outputs/<запуск>/.action.json')},
 entities:{file:'lib/entities/entities.js',usage:'<process> [local|demo|live] [params.json]',purpose:'Разрешить сущности и подключения процесса',...definitionCode,scopeNote:'Глубокая проверка может загрузить и выполнить код определения; только доверенные определения'},
 skills:{file:'lib/entities/skills.js',usage:'',purpose:'Прочитать каталог скиллов без тел инструкций',...readOnly},
 processes:{file:'lib/entities/process-catalog.js',usage:'[--all] [--level master|team|my] [--team <код>]',purpose:'Прочитать рабочий каталог; --all включает учебные и устаревшие определения',...readOnly},
 run:{file:'lib/integrations/gigacode-run.js',usage:`<${Object.keys(runOperations).join('|')}> <spec.json>|--stdin|--output <run> [--step <step>] [--attempt-id <id>] [--result-name <file>] [--full]`,purpose:'Получить допустимую операцию, сохранить или восстановить запуск; компактный JSON, --full — полный ответ',scope:'local-write',operations:runOperations},
 config:{file:'lib/config/config.js',usage:'--json | --process <name> [--params <file>] | --migrate-process-settings [--apply] | --rollback-process-settings <id>',purpose:'Проверить настройки; явно перенести файлы параметров процесса или откатить перенос',scope:'local-write',operations:configOperations,scopeNote:'--json/--process и план миграции: чтение; --apply/--rollback-process-settings: локальная запись'},
 'setup-status':{file:'lib/config/setup-state.js',usage:'',purpose:'Безопасно прочитать факты о личной настройке',...readOnly},
 access:{file:'lib/config/access.js',usage:`[${Object.keys(accessOperations).join('|')}] [--list <файл вывода mcp list>] [--client <файл настроек клиента>] [--process <имя> [--params <файл>]] [--json]`,purpose:'Сверить справочник mcpServersAlias с поднятыми подключениями: survey, plan, status',scope:'read-only',operations:accessOperations,scopeNote:'Читает проектный settings.json, сохранённый вывод клиента и адреса переменных env вида _URL из файла настроек клиента; значения доступов не читает'},
 check:{file:'lib/validation/validate.js',usage:'[--process <name> [--demo] [--params <file>]] [--level master|team|my] [--team <code>] [--only <rule>] [--root <folder>] [--json]',purpose:'Проверить структуру или готовность процесса',...definitionCode,scopeNote:'Проверка структуры читает файлы; проверка готовности может загрузить и выполнить код определения'},
 test:{file:'../tests/run.js',usage:'[--level master|team|my] [--team <код>]',purpose:'Запустить самотесты репозитория; агент вызывает только по явной просьбе пользователя',scope:'temporary-files',writes:['<временный каталог самотестов>/']},
 'hooks-install':{file:'lib/git/install-hooks.js',usage:'',purpose:'Установить локальную защиту Git при инициализации',scope:'git-local-write',writes:['<локальный Git>/hooks/','<локальный Git>/config']},
 'promote-plan':{file:'lib/git/promotion-plan.js',usage:'--target <origin/master|origin/team-code>',purpose:'Рассчитать план переноса без копирования и отправки',...readOnly}
};
function main(args){
 const [command,...rest]=args;
 if(!command||command==='--help'||command==='help'){
  if(rest.length){console.error('Использование: node tools/kit.js --help | --json | <command> [args]');return 2;}
  console.log('RocKit: node tools/kit.js <command> [args]\n');
  for(const [name,item]of Object.entries(commands))console.log(`${name.padEnd(15)} ${item.purpose}\n                ${item.usage}${item.scopeNote?'\n                '+item.scopeNote:''}`);
  return 0;
 }
 if(command==='--json'&&!rest.length){console.log(JSON.stringify(Object.fromEntries(Object.entries(commands).map(([name,{file,...info}])=>[name,info])),null,2));return 0;}
 if(!Object.hasOwn(commands,command)){console.error('Неизвестная команда. Справка: node tools/kit.js --help');return 2;}
 const result=spawnSync(process.execPath,[path.join(__dirname,commands[command].file),...rest],{stdio:'inherit'});
 if(result.error){console.error(result.error.message);return 1;}
 return result.status??1;
}
module.exports={commands,main};
if(require.main===module)process.exitCode=main(process.argv.slice(2));
