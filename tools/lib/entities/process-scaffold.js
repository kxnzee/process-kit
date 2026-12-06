'use strict';

const fs = require('node:fs');
const path = require('node:path');
const plan = require('./authoring-plan');
const {hash} = require('../runtime/run-storage');
const { inspect: inspectSetup } = require('../config/setup-state');
const { inside } = require('../core/safe-path');
const { parseFrontmatter } = require('../core/markdown');
const { NAME, owner } = require('./process-model');
const { canonicalFile, scopeFor, visible } = require('./process-facts');

function scaffold(cwd, spec) {
  const name = spec?.process;
  if (typeof name !== 'string' || !Object.hasOwn(spec, 'process') || Object.keys(spec).some(key=>!['process','expect','resultNameSource'].includes(key))) {
    throw new Error('scaffold: нужны имя process и необязательный независимый expect');
  }
  if (name.match(NAME)?.[0] !== name || name === 'example') throw new Error('Неверное имя процесса');
  const dir = `processes/${name}`;
  const file = `${dir}/PROCESS.md`;
  const ownership = owner(name);
  const prefix = ownership.level === 2 ? 'my-' : ownership.level === 1 ? `team-${ownership.team}-` : '';
  if (!canonicalFile(file) || !NAME.test(name.slice(prefix.length)) || (!prefix && name.startsWith('team-'))) {
    throw new Error('Неверное имя или префикс процесса');
  }
  const scope = scopeFor(cwd);
  const level = ['master', 'team', 'my'][ownership.level];
  if (level === 'my' && scope.level === level) {
    const { personalReady, personal, issues } = inspectSetup(cwd);
    if (!personalReady) {
      const reason = issues.join(', ') || personal.state;
      throw new Error(`Личная копия не готова к созданию процесса (${reason}). Завершите настройку через rk-init.`);
    }
  }
  if (scope.level !== level || !visible(name, scope)) {
    throw new Error('Имя процесса не соответствует уровню и владельцу текущей рабочей копии');
  }

  const source = fs.readFileSync(inside(cwd, 'processes/example/PROCESS.md'), 'utf8');
  const content = spec.expect!==undefined ? plan.build(name,spec.expect,cwd) : source
    .replace(/^name: example(?=\r?$)/m, `name: ${name}`)
    .replace(/^При создании своего скопируй всю папку и выполни README\.md\. /m, '');
  if (parseFrontmatter(content).data?.name !== name) throw new Error('Шаблон процесса повреждён');

  const anchor=inside(cwd,plan.pin(name));
  const body=spec.expect!==undefined ? plan.encode(spec.expect) : null;
  if(fs.existsSync(anchor)&&(!body||hash(body)!==fs.readFileSync(anchor,'utf8').trim())){
    throw new Error('Для этого имени уже сохранён иной план');
  }
  if (Object.hasOwn(spec, 'resultNameSource')) {
    if (!body || typeof spec.resultNameSource !== 'string') {
      throw new Error('Для сверки имени нужны expect и исходный текст поручения');
    }
    const literal = spec.expect.resultName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filename = new RegExp(`(?:^|[^\\p{L}\\p{N}_./\\\\-])${literal}(?![\\p{L}\\p{N}_/\\\\-]|\\.[\\p{L}\\p{N}])`, 'u');
    if (!filename.test(spec.resultNameSource)) {
      throw new Error('Имя результата из плана отсутствует в исходном поручении: ' + spec.expect.resultName);
    }
  }
  const target = inside(cwd, dir);
  try {
    fs.mkdirSync(target);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Путь процесса уже занят: ' + dir);
    throw error;
  }
  let storedPlan;
  let definition;
  let fd;
  try {
    if(body){
      if(!fs.existsSync(anchor)){
        fs.mkdirSync(path.dirname(anchor),{recursive:true});
        fs.writeFileSync(anchor,hash(body)+'\n',{flag:'wx',mode:0o600});
      }
      const resource=inside(cwd,plan.file(name));
      fs.writeFileSync(resource,body,{flag:'wx',mode:0o600});
      storedPlan=resource;
    }
    definition = inside(cwd, file);
    fd = fs.openSync(definition, 'wx');
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    // Cleanup runs only after a successful openSync; a concurrent swap of a parent
    // directory after the path check is not covered here.
    if(storedPlan)fs.rmSync(storedPlan,{force:true});
    if (fd !== undefined) fs.rmSync(definition, { force: true });
    try { fs.rmdirSync(target); } catch { /* Не удаляем чужие файлы из занятой папки. */ }
    throw error;
  }
  return { process: name, status: 'draft', file, ...(body?{plan:plan.file(name),planHash:hash(body)}:{}) };
}

module.exports = { scaffold };
