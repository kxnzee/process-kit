'use strict';
const fixture = require('../fixture');
const ctx = fixture();
const { fs, path, assert, tmp, source, write, check, validate, model, allowedReference, validRunFolderName, parseFrontmatter } = ctx;
try {
  check('живой источник без конфига', () => validate(['--process', 'sdd-stories-report'], false, 'нужна настройка'));
  const config = { schemaVersion: 2, team: {id:'test',name:'Test',owners:[]}, taskStores: [{ id: 'tasks', enabled: true, adapter: 'adapters/jira/ADAPTER.md', mcpServer: 'jira-sigma-alias', fieldInstance: 'sigma', baseUrl: 'https://example.invalid', issueUrlTemplate: '{key}', projects: ['TEST'], modules: [] }], codeStores: [{ id: 'code', adapter: 'adapters/bitbucket/ADAPTER.md', mcpServer: 'jira-sigma-alias', baseUrl: 'https://example.invalid', repositories: [{ projectKey: 'TEST', slug: 'repo', defaultBranch: 'master' }], acceptTargetBranches: ['master'] }], defaults: { taskStore: 'tasks', codeStore: 'code' } };
  const save = () => write('config/team/config.json', JSON.stringify(config)); save();
  check('только выбранные записи', () => { config.taskStores.push({ id: 'other', projects: ['TODO'] }); save(); validate(['--process', 'sdd-stories-report'], true); });
  check('частично заполненный массив', () => { config.taskStores[0].projects.push('TODO'); save(); validate(['--process', 'sdd-stories-report'], false, 'projects'); config.taskStores[0].projects.pop(); save(); });
  check('вложенный TODO в репозитории', () => { config.codeStores[0].repositories[0].slug = 'TODO'; save(); validate(['--process', 'sdd-stories-report'], false, 'repositories[].slug'); config.codeStores[0].repositories[0].slug = 'repo'; save(); });
  check('disabled', () => { config.taskStores[0].enabled = false; save(); validate(['--process', 'sdd-stories-report'], false, 'выключено'); config.taskStores[0].enabled = true; save(); });
  check('absence of enabled permits selection while required TODO fields still block it', () => {
    delete config.taskStores[0].enabled; save(); validate(['--process', 'sdd-stories-report'], true);
    config.taskStores[0].mcpServer='TODO'; save(); validate(['--process', 'sdd-stories-report'], false, 'mcpServer');
    config.taskStores[0].mcpServer='jira-sigma-alias'; save();
  });
  check('не подставлять первую запись', () => { config.defaults.taskStore = 'missing'; save(); validate(['--process', 'sdd-stories-report'], false, 'missing'); config.defaults.taskStore = 'tasks'; save(); });
  check('явный выбор записи приоритетнее defaults', () => { write('params.json', '{"taskStore":"other"}'); validate(['--process', 'sdd-stories-report', '--params', path.join(tmp, 'params.json')], false, 'other'); });
  check('точный запрос, без fallback', () => { write('params.json', '{"queryFile":"processes/sdd-stories-report/queries/missing.md"}'); validate(['--process', 'sdd-stories-report', '--demo', '--params', path.join(tmp, 'params.json')], false, 'queries/missing.md'); });
  check('query parameters must be an object before execution', () => {
    write('params.json', '{"parameters":[]}');
    validate(['--process', 'sdd-stories-report', '--demo', '--params', path.join(tmp, 'params.json')], false, 'Нужен объект аргументов');
  });
  check('посторонний запрос не блокирует', () => { write('processes/sdd-stories-report/queries/unused.md', 'taskStores[].missing\n'); validate(['--process', 'sdd-stories-report'], true); });
  check('роль поля без подтверждения в контексте', () => {
    const query = 'processes/sdd-stories-report/queries/stories.md';
    const original = fs.readFileSync(path.join(tmp, query), 'utf8');
    write(query, original.replace('taskFields: [ke]', 'taskFields: [ke, devPanelOnly]'));
    try { validate(['--process', 'sdd-stories-report'], false, 'devPanelOnly'); } finally { write(query, original); }
  });
  check('роль требует строки темы контекста', () => {
    const topic = 'context/master/jira-instances/CONTEXT.md';
    const original = fs.readFileSync(path.join(tmp, topic), 'utf8');
    write(topic, original.replace(/^\| `ke`.*$/gm, ''));
    try { validate(['--process', 'sdd-stories-report'], false, 'роли полей ke'); } finally { write(topic, original); }
  });
  check('подтверждением не считается упоминание в графе имени поля', () => {
    const topic = 'context/master/jira-instances/CONTEXT.md';
    const original = fs.readFileSync(path.join(tmp, topic), 'utf8');
    write(topic, original.replace(/^\| `ke` \| КЭ \|[^|]*\|/gm, '| `ke` | КЭ (имена смотрят в get_fields) | уточнить |'));
    try { validate(['--process', 'sdd-stories-report'], false, 'роли полей ke'); } finally { write(topic, original); }
  });
  check('ролью не считается строка без чтения списка полей в графе подтверждения', () => {
    const topic = 'context/master/jira-instances/CONTEXT.md';
    const original = fs.readFileSync(path.join(tmp, topic), 'utf8');
    write(topic, original.replace(/^\| `ke` \| КЭ \|[^|]*\|/gm, '| `ke` | КЭ | описание от 2026-11-16 |'));
    try { validate(['--process', 'sdd-stories-report'], false, 'роли полей ke'); } finally { write(topic, original); }
  });
  check('пустая графа «Поле» роль не подтверждает', () => {
    const topic = 'context/master/jira-instances/CONTEXT.md';
    const original = fs.readFileSync(path.join(tmp, topic), 'utf8');
    write(topic, original.replace(/^\| `ke` \| КЭ \|/gm, '| `ke` |  |'));
    try { validate(['--process', 'sdd-stories-report'], false, 'роли полей ke'); } finally { write(topic, original); }
  });
  check('подтверждение другой инсталляции гейт не открывает', () => {
    const topic = 'context/master/jira-instances/CONTEXT.md';
    const original = fs.readFileSync(path.join(tmp, topic), 'utf8');
    write(topic, original.replace(/^sigma — [\s\S]*?(?=^delta —)/m, ''));
    try { validate(['--process', 'sdd-stories-report'], false, 'не подтверждены для выбранной инсталляции'); } finally { write(topic, original); }
  });
  check('отсутствующий уровень контекста называется своей ошибкой', () => {
    const stored = path.join(tmp, 'ctx-level-backup');
    fs.cpSync(path.join(tmp, 'context/master'), stored, { recursive: true });
    fs.rmSync(path.join(tmp, 'context/master'), { recursive: true, force: true });
    try { validate(['--process', 'sdd-stories-report'], false, 'уровень контекста master не найден'); } finally {
      fs.cpSync(stored, path.join(tmp, 'context/master'), { recursive: true });
      fs.rmSync(stored, { recursive: true, force: true });
    }
  });
  check('тема без файла CONTEXT.md называется своей ошибкой', () => {
    const topic = path.join(tmp, 'context/master/jira-instances/CONTEXT.md');
    const original = fs.readFileSync(topic);
    fs.rmSync(topic);
    try { validate(['--process', 'sdd-stories-report'], false, 'в теме контекста master/jira-instances нет файла CONTEXT.md'); } finally { fs.writeFileSync(topic, original); }
  });
  check('прежняя форма configFields не требует блока taskFields, а предупреждает', () => {
    const query = 'processes/sdd-stories-report/queries/stories.md';
    const original = fs.readFileSync(path.join(tmp, query), 'utf8');
    write(query, original.replace('configFields: [baseUrl', 'configFields: [taskFields.ke, baseUrl'));
    try { validate(['--process', 'sdd-stories-report'], true, 'номер поля больше не берётся из настроек'); } finally { write(query, original); }
  });
  check('запись с блоком taskFields получает предупреждение, а не ошибку', () => {
    config.taskStores[0].taskFields = { ke: 'customfield_123' }; save();
    try { validate(['--only', 'connections'], true, 'хранит блок taskFields'); } finally { delete config.taskStores[0].taskFields; save(); }
  });
  check('возможности подключения с ролями обязаны обещать listFields', () => {
    config.taskStores[0].capabilities = ['searchIssues', 'getIssues', 'getIssue']; save();
    try { validate(['--process', 'sdd-stories-report'], false, 'для ролей полей нужен listFields'); } finally { delete config.taskStores[0].capabilities; save(); }
  });
} finally { ctx.close(); }
