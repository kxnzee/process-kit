'use strict';

// rockit-loader v2
// Поставка локальных MCP-серверов держит сборку модуля под каждую платформу рядом со штатной
// записью: build/Release/kerberos.<os>-<cpu>.node. Штатный загрузчик смотрит в одну фиксированную
// запись, поэтому чужая сборка давала ERR_DLOPEN_FAILED без указания платформы — выглядит как
// «модуль сломан», хотя просто нет записи под эту ОС. Порядок ниже: сначала запись своей
// платформы, затем универсальная (под macOS один файл закрывает оба процессора), затем штатная
// (Windows-поставка работает без изменений), затем Debug.
const RELEASE = '../build/Release/';
const RECORDS = ['kerberos.' + process.platform + '-' + process.arch + '.node', 'kerberos.' + process.platform + '-universal.node'];

function loadBindings() {
  const candidates = RECORDS.map((name) => RELEASE + name).concat([RELEASE + 'kerberos.node', '../build/Debug/kerberos.node']);
  const tried = [];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      // Строку «Require stack: …» из сообщения убираем: три таких блока в одной строке нечитаемы.
      const reason = String((error && error.message) || error).split('\n')[0];
      tried.push(candidate.replace('../', '') + ' — ' + reason);
    }
  }
  throw new Error('kerberos: модуль не загружен для ' + process.platform + '/' + process.arch + '; пробовал ' + tried.join(' · '));
}

module.exports = { loadBindings };
