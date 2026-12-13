// Точка входа команды kit.js share-plan; разбор и реализация — в share.js.
const { run } = require('./share');
if (require.main === module) {
  try { console.log(JSON.stringify(run('share-plan', process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
