#!/usr/bin/env node
'use strict';
// Нативные записи модуля kerberos в поставке локальных MCP-серверов.
// Схема: рядом со штатной записью build/Release/kerberos.node лежит запись своей платформы
// под именем kerberos.<os>-<cpu>.node, а lib/util.js пакета выбирает её (эталон патча —
// .gigacode/mcp/kerberos-loader.js). Платформа записи определяется по байтам заголовка и
// сверяется с именем файла: переименованный чужой файл даёт отказ здесь, а не ERR_DLOPEN_FAILED
// на машине человека.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = 'mcp-email';
const PKG = 'kerberos';
const RELEASE = path.join('node_modules', PKG, 'build', 'Release');
const LOADER_SRC = path.join(__dirname, 'kerberos-loader.js');
const MARKER = 'rockit-loader';
const UPSTREAM_MARKS = ['function loadBindings', "require('../build/Release/kerberos.node')"];
const USAGE = [
  'node .gigacode/mcp/native-overlay.js check [--server <папка сервера>] [--archive <localmcp.bundle>]',
  'node .gigacode/mcp/native-overlay.js info <файл сборки>',
  'node .gigacode/mcp/native-overlay.js stage --binary <файл сборки> --source "<происхождение>"',
  '    [--server <папка>] [--from <дерево с пересобранным пакетом>] [--archive <localmcp.bundle>]',
  'node .gigacode/mcp/native-overlay.js repack [--archive <localmcp.bundle>] [--out <файл>] [--yes]',
  '',
  'check читает распакованное дерево копии и, по желанию, центральный каталог архива поставки;',
  'info разбирает формат и платформу одного файла по его байтам;',
  'stage укладывает собранную запись в дерево, накладывает патч загрузчика из kerberos-loader.js',
  'и возвращает штатную запись из архива, если пересборка заменила её чужой;',
  'repack дописывает записи дерева в архив поставки и собирает каталог заново — прежние записи',
  'остаются байт в байт; без --yes результат идёт в <архив>.new.',
].join('\n');

function sha256(buffer) { return require('node:crypto').createHash('sha256').update(buffer).digest('hex'); }
function say(line) { console.log(line); }
function show(target) { const rel = path.relative(ROOT, target); return !rel || rel.startsWith('..') ? target : rel.replace(/\\/g, '/'); }
function fail(lines) { for (const line of [].concat(lines)) say('ОТКАЗ: ' + line); process.exitCode = 1; }

// --- ZIP: только чтение; содержимое расходится по одной записи, весь архив не распаковывается ---
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[i] = c; }
  return table;
})();
function crc32(buffer) {
  let c = -1;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function zipIndex(buffer) {
  let eocd = -1;
  for (let off = buffer.length - 22; off >= Math.max(0, buffer.length - 65557); off--) if (buffer.readUInt32LE(off) === 0x06054b50) { eocd = off; break; }
  if (eocd < 0) throw new Error('концевой записи нет — файл не похож на ZIP');
  const count = buffer.readUInt16LE(eocd + 10), start = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || start === 0xffffffff) throw new Error('zip64 этим средством не читается');
  const clen = buffer.readUInt16LE(eocd + 20);
  const entries = new Map();
  for (let p = start, i = 0; i < count; i++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('центральный каталог повреждён на записи ' + (i + 1));
    const nl = buffer.readUInt16LE(p + 28), el = buffer.readUInt16LE(p + 30), cl = buffer.readUInt16LE(p + 32);
    // Поля центрального каталога и сырые байты имени сохраняются: перепакетование прежние записи
    // переносит дословно, а не пересобирает по своему усмотрению.
    entries.set(buffer.toString('utf8', p + 46, p + 46 + nl).replace(/\\/g, '/'), {
      vmade: buffer.readUInt16LE(p + 4), vneed: buffer.readUInt16LE(p + 6), flags: buffer.readUInt16LE(p + 8),
      method: buffer.readUInt16LE(p + 10), mtime: buffer.readUInt16LE(p + 12), mdate: buffer.readUInt16LE(p + 14),
      crc: buffer.readUInt32LE(p + 16), csize: buffer.readUInt32LE(p + 20), usize: buffer.readUInt32LE(p + 24),
      iattr: buffer.readUInt16LE(p + 36), eattr: buffer.readUInt32LE(p + 38), local: buffer.readUInt32LE(p + 42),
      name: buffer.subarray(p + 46, p + 46 + nl), extra: buffer.subarray(p + 46 + nl, p + 46 + nl + el),
      comment: buffer.subarray(p + 46 + nl + el, p + 46 + nl + el + cl),
    });
    p += 46 + nl + el + cl;
  }
  return { entries, count, start, eocd, comment: buffer.subarray(eocd + 22, eocd + 22 + clen) };
}
// Размеры берутся из центрального каталога: в локальной записи их может не быть (флаг описателя).
function zipData(buffer, entry) {
  const at = entry.local + 30 + buffer.readUInt16LE(entry.local + 26) + buffer.readUInt16LE(entry.local + 28);
  const packed = buffer.subarray(at, at + entry.csize);
  const data = entry.method === 0 ? Buffer.from(packed) : zlib.inflateRawSync(packed);
  if (data.length !== entry.usize) throw new Error('длина распакованных данных не совпала');
  if (crc32(data) !== entry.crc) throw new Error('контрольная сумма ZIP не совпала — файл повреждён');
  return data;
}

// --- что лежит в файле: формат и платформа по байтам ---
const ELF_MACHINES = { 0x3e: 'x64', 0xb7: 'arm64' };
function binaryInfo(buffer) {
  if (buffer.length < 64) throw new Error('запись короче заголовка');
  if (buffer.toString('latin1', 0, 4) === '\u007fELF') return elfInfo(buffer);
  if (buffer.toString('latin1', 0, 2) === 'MZ') throw new Error('это PE — сборка под Windows (' + buffer.length + ' байт), записью под другую платформу она не является');
  const magic = buffer.readUInt32BE(0);
  if (magic === 0xcafebabe || magic === 0xcafebabf) return machoInfo(buffer, magic, true);
  if (magic === 0xfeedfacf || magic === 0xcffaedfe) return machoInfo(buffer, magic, false);
  throw new Error('формат записи не распознан (первые байты 0x' + buffer.subarray(0, 4).toString('hex') + ')');
}
function elfInfo(buffer) {
  if (buffer[4] !== 2) throw new Error('ELF32 в поставке не поддерживается');
  if (buffer[5] !== 1) throw new Error('ELF с обратным порядком байт не подходит');
  const machine = ELF_MACHINES[buffer.readUInt16LE(18)];
  if (!machine) throw new Error('архитектура ELF 0x' + buffer.readUInt16LE(18).toString(16) + ' в поставке не поддерживается');
  const type = { 2: 'EXEC', 3: 'DYN' }[buffer.readUInt16LE(16)] || 'type' + buffer.readUInt16LE(16);
  const phoff = Number(buffer.readBigUInt64LE(32)), phentsize = buffer.readUInt16LE(54), phnum = buffer.readUInt16LE(56);
  if (!phnum || phnum > 2048 || phoff + phnum * phentsize > buffer.length) throw new Error('таблица сегментов за пределами файла');
  const loads = []; let dyn = null;
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize, kind = buffer.readUInt32LE(o);
    const seg = { off: Number(buffer.readBigUInt64LE(o + 8)), vaddr: Number(buffer.readBigUInt64LE(o + 16)), filesz: Number(buffer.readBigUInt64LE(o + 32)) };
    if (kind === 1) loads.push(seg); else if (kind === 2 && !dyn) dyn = seg;
  }
  let needed = null, note = null;
  if (dyn && dyn.filesz >= 16 && dyn.filesz / 16 <= 8192) {
    const tags = []; let strtab = null;
    for (let i = 0; i * 16 < dyn.filesz; i++) {
      const o = dyn.off + i * 16, tag = buffer.readBigInt64LE(o), val = Number(buffer.readBigUInt64LE(o + 8));
      if (tag === 0n) break;
      if (tag === 5n) strtab = val; else if (tag === 1n) tags.push(val);
    }
    const at = (vaddr) => { for (const l of loads) if (vaddr >= l.vaddr && vaddr < l.vaddr + l.filesz) return l.off + (vaddr - l.vaddr); return -1; };
    const base = strtab === null ? -1 : at(strtab);
    // DT_STRTAB — адрес, а DT_NEEDED — смещение внутри строковой таблицы (тип DT_STRZ), не адрес:
    // чтение значения как адреса даёт обрывки имён символов вместо имён библиотек.
    if (base >= 0) needed = tags.map((v) => { const s = at(strtab + v); if (s < 0) return '?'; let e = s; while (e < buffer.length && buffer[e] !== 0) e++; return buffer.toString('utf8', s, e); });
    else note = 'сегмент строк не найден — DT_NEEDED не разобран';
  } else note = dyn ? 'сегмент динамики подозрительного размера — DT_NEEDED не разобран' : 'сегмента динамики нет — DT_NEEDED не разобран';
  // Верхняя оценка требования по glibc по строкам версий символов: завышена, но не занижена.
  const versions = [...buffer.toString('latin1').matchAll(/GLIBC_(\d+)\.(\d+)/g)].map((m) => [+m[1], +m[2]]);
  versions.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // ELF под x64 считаем сборкой под Linux: FreeBSD в поставке не поддерживается отдельной записью.
  const platform = 'linux-' + machine;
  return { os: 'linux', platform, platforms: [platform], record: platform, kind: 'ELF64 ' + machine + ' ' + type, needed, note,
    glibcMax: versions.length ? versions[versions.length - 1].join('.') : null };
}
// Mach-O: тонкая запись несёт один процессор, fat (универсальная) — несколько сборок в одном файле.
// Под macOS собранный пакет отдаёт именно fat-файл, поэтому одна запись закрывает оба CPU.
const MACHO_CPUS = { 7: 'ia32', 0x01000007: 'x64', 0x0100000c: 'arm64', 0x0200000c: 'arm64' };
const MACHO_DYLIBS = { 0xc: '', 0x80000018: ' (слабая)', 0x8000001b: ' (восходящая)', 0x8000001f: ' (переэкспорт)' };
function machoInfo(buffer, magic, fat) {
  const slabs = [];
  if (fat) {
    // Заголовок универсальной записи всегда в big-endian, а порядок байт сборки задаёт её
    // собственный признак формата: его читают отдельно для каждой сборки.
    const count = buffer.readUInt32BE(4), wide = magic === 0xcafebabf, span = wide ? 32 : 20;
    if (!count || count > 16) throw new Error('в универсальной записи подозрительное число сборок: ' + count);
    if (8 + count * span > buffer.length) throw new Error('таблица сборок универсальной записи за пределами файла');
    for (let i = 0; i < count; i++) {
      const o = 8 + i * span, at = wide ? Number(buffer.readBigUInt64BE(o + 8)) : buffer.readUInt32BE(o + 8);
      if (at + 32 > buffer.length) throw new Error('сборка универсальной записи указана за пределами файла');
      const le = buffer.readUInt32LE(at) === 0xfeedfacf;
      if (!le && buffer.readUInt32BE(at) !== 0xfeedfacf) throw new Error('по смещению ' + at + ' нет заголовка Mach-O 64');
      const raw = le ? buffer.readUInt32LE(at + 4) : buffer.readUInt32BE(at + 4);
      slabs.push({ cpu: MACHO_CPUS[raw] || ('cpu0x' + raw.toString(16)), at, le });
    }
  } else {
    if (buffer.readUInt32LE(0) !== 0xfeedfacf) throw new Error('Mach-O с обратным порядком байт в поставке не поддерживается');
    const raw = buffer.readUInt32LE(4);
    slabs.push({ cpu: MACHO_CPUS[raw] || ('cpu0x' + raw.toString(16)), at: 0, le: true });
  }
  // Команды загрузки читаем из первой сборки: списки библиотек и минимальная версия системы в них совпадают.
  const head = slabs[0].at, u32 = slabs[0].le ? (o) => buffer.readUInt32LE(o) : (o) => buffer.readUInt32BE(o);
  const filetype = u32(head + 12), ncmds = u32(head + 16);
  const needed = []; let minos = null, note = null;
  if (!ncmds || ncmds > 4096) note = 'число команд загрузки подозрительно — зависимости не разобраны';
  else {
    let o = head + 32;
    for (let i = 0; i < ncmds; i++) {
      if (o + 8 > buffer.length) { note = 'команды загрузки вышли за пределы файла — разбор оборван'; break; }
      const cmd = u32(o), size = u32(o + 4);
      if (size < 8 || o + size > buffer.length) { note = 'размер команды загрузки некорректен — разбор оборван'; break; }
      if (cmd in MACHO_DYLIBS) {
        const from = o + u32(o + 8);
        let e = from; while (e < buffer.length && buffer[e] !== 0) e++;
        if (from > o && from < buffer.length) needed.push(buffer.toString('utf8', from, e) + MACHO_DYLIBS[cmd]);
      } else if (cmd === 0x32) {
        const raw = u32(o + 12); minos = ((raw >> 16) & 0xffff) + '.' + ((raw >> 8) & 0xff) + '.' + (raw & 0xff);
      } else if (cmd === 0x24) { const raw = u32(o + 8); minos = ((raw >> 16) & 0xffff) + '.' + ((raw >> 8) & 0xff) + '.' + (raw & 0xff); }
      o += size;
    }
  }
  if (filetype !== 6) note = [note, 'тип Mach-O ' + filetype + ' — не динамическая библиотека'].filter(Boolean).join('; ');
  const cpus = [...new Set(slabs.map((s) => s.cpu))];
  const platforms = cpus.map((cpu) => 'darwin-' + cpu);
  return { os: 'darwin', platform: platforms.join('+'), platforms, record: 'darwin' + (platforms.length > 1 ? '-universal' : '-' + cpus[0]),
    kind: 'Mach-O ' + (platforms.length > 1 ? 'universal (' + cpus.join(' + ') + ')' : cpus[0]), needed, note, minos };
}
function describe(info) {
  const parts = [info.kind];
  parts.push(info.needed && info.needed.length ? 'нужны: ' + info.needed.join(', ') : 'библиотек в заголовке нет' + (info.note ? ' — ' + info.note : ''));
  if (info.glibcMax) parts.push('верхняя оценка glibc: ' + info.glibcMax);
  else if (info.os === 'linux') parts.push('версий GLIBC не найдено');
  if (info.minos) parts.push('минимальная система: ' + info.minos);
  return parts.join(' · ');
}

// --- состояние распакованного дерева ---
function serverDirOf(options) {
  const server = path.resolve(options.server || path.join(ROOT, '.gigacode', 'mcp', SERVER));
  if (path.basename(server) !== SERVER) throw new Error('--server должен указывать на папку ' + SERVER + ', а не на ' + path.basename(server));
  return server;
}
function loaderState(serverDir, source) {
  const file = path.join(serverDir, 'node_modules', PKG, 'lib', 'util.js');
  if (!fs.existsSync(file)) return { file, state: 'нет файла загрузчика' };
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(MARKER)) return { file, state: text === source ? 'патч наложен (эталон копии)' : 'патченый, но не совпадает с эталоном копии', sha256: sha256(Buffer.from(text, 'utf8')) };
  if (UPSTREAM_MARKS.every((mark) => text.includes(mark))) return { file, state: 'штатный загрузчик пакета — патч не наложен', patchable: true };
  return { file, state: 'загрузчик изменён вне поставки — правку не вносим', sha256: sha256(Buffer.from(text, 'utf8')) };
}
function recordInfo(file) {
  if (!fs.existsSync(file)) return null;
  const buffer = fs.readFileSync(file), name = path.basename(file);
  const out = { name, bytes: buffer.length, sha: sha256(buffer) };
  try { out.info = binaryInfo(buffer); } catch (error) { out.error = error.message; }
  const declared = /^kerberos\.([a-z0-9]+-[a-z0-9]+)\.node$/.exec(name);
  out.declared = declared ? declared[1] : null;
  out.mismatch = !!(out.info && out.declared && out.declared !== out.info.record && !out.info.platforms.includes(out.declared));
  out.bad = out.mismatch || !!(out.declared && out.error);
  return out;
}
function printRecord(record, label) {
  if (!record) { say(label + ': нет файла'); return; }
  say(label + ': ' + record.name + ' · ' + record.bytes + ' байт · sha256 ' + record.sha);
  if (record.error) say('  формат: ' + record.error + (record.declared ? ' — РАСХОЖДЕНИЕ с именем' : ' — имени платформа не обещает'));
  else {
    say('  ' + describe(record.info));
    say(record.mismatch ? '  РАСХОЖДЕНИЕ: имя обещает ' + record.declared + ', в файле ' + record.info.platform
      : record.declared ? '  имя файла совпадает с платформой заголовка' : '  платформа в имени не указана — грузится штатным порядком');
  }
}
function checkTree(options) {
  const server = serverDirOf(options);
  const dir = path.join(server, RELEASE);
  say('дерево: ' + show(server));
  printRecord(recordInfo(path.join(dir, 'kerberos.node')), 'штатная запись');
  const wanted = ['kerberos.' + os.platform() + '-' + os.arch() + '.node', 'kerberos.' + os.platform() + '-universal.node'];
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /^kerberos\.[a-z0-9]+-[a-z0-9]+\.node$/.test(name)) : [];
  if (!names.length) say('платформенных записей kerberos.<os>-<cpu>.node в дереве нет');
  const records = names.map((name) => { const record = recordInfo(path.join(dir, name)); printRecord(record, 'запись'); return record; });
  const loader = loaderState(server, fs.readFileSync(LOADER_SRC, 'utf8'));
  say('загрузчик: ' + loader.state + (loader.sha256 ? ' · sha256 ' + loader.sha256.slice(0, 16) + '…' : ''));
  const present = wanted.filter((name) => fs.existsSync(path.join(dir, name)));
  const broken = records.filter((record) => record.bad).length;
  if (broken) say('платформенных записей с расхождением имени и формата: ' + broken);
  say('эта машина ' + os.platform() + '/' + os.arch() + ': ' + (present.length ? 'подходит ' + present.join(' и ') : 'нет ни ' + wanted[0] + ', ни ' + wanted[1])
    + (os.platform() === 'win32' ? ' — для Windows достаточно штатной записи' : present.length ? '' : ', сервер Почты не запустится'));
  if (!present.length && os.platform() !== 'win32') say('дальше: получить запись для ' + os.platform() + '/' + os.arch() + ' и уложить её командой stage (см. .gigacode/mcp/BUNDLE.md)');
  return !broken && (present.length > 0 || os.platform() === 'win32');
}
// Имена записей в архиве идут без префикса копии (.gigacode/mcp/), но поставка прежних лет
// встречалась и с ним.
function plain(name) { return name.replace(/^\.?\/?(?:\.gigacode\/mcp\/)?/, ''); }
function checkArchive(file) {
  const buffer = fs.readFileSync(file);
  const { entries, count } = zipIndex(buffer);
  say('архив: ' + show(file) + ' · записей ' + count);
  const release = SERVER + '/' + RELEASE.split(path.sep).join('/') + '/';
  const found = [...entries.keys()].map((name) => ({ raw: name, path: plain(name) })).filter((item) => item.path.startsWith(release) || item.path.endsWith(PKG + '/lib/util.js'));
  let patched = false, hasRecord = false;
  for (const item of found.filter((entry) => !entry.raw.endsWith('/'))) {
    const entry = entries.get(item.raw);
    const notes = ['распакованных ' + entry.usize + ' байт'];
    let data = null;
    try { data = zipData(buffer, entry); notes.push('sha256 ' + sha256(data).slice(0, 16) + '…'); } catch (error) { notes.push(error.message); }
    if (data && item.path.endsWith('lib/util.js')) { patched = data.toString('utf8').includes(MARKER); notes.push(patched ? 'патч наложен' : 'штатный загрузчик'); }
    else if (data) {
      try { notes.push(binaryInfo(data).kind); hasRecord = hasRecord || /kerberos\.[a-z0-9]+-[a-z0-9]+\.node$/.test(item.path); }
      catch (error) { notes.push(error.message.replace(/ \(\d+ байт\)/, '')); }
    }
    say('  ' + (item.path.startsWith(release) ? item.path.slice(release.length) : item.path) + ' — ' + notes.join(' · '));
  }
  say('архив ' + (hasRecord && patched ? 'перепакетирован под схему с записями платформ'
    : 'ещё не перепакетирован: ' + [!patched && 'патча загрузчика нет', !hasRecord && 'платформенной записи нет'].filter(Boolean).join(', ')));
}

// Пересборка на месте («npm rebuild kerberos») заменяет штатную запись build/Release/kerberos.node
// сборкой своей платформы. Если с этого дерева перепакетировать поставку, чужую сборку получат и
// Windows-машины, поэтому эталон возвращают из архива. Сверка по sha256, а не по имени файла.
function restoreStockRecord(dir, options) {
  const stock = path.join(dir, 'kerberos.node'), current = recordInfo(stock);
  if (!current) return;
  if (!options.archive) {
    if (current.info && current.info.platform !== 'win32') say('внимание: штатная запись kerberos.node в дереве — сборка ' + current.info.platform + '; при перепакетировании её получат и Windows-машины. Добавь --archive .gigacode/mcp/localmcp.bundle');
    return;
  }
  const buffer = fs.readFileSync(path.resolve(options.archive));
  const { entries } = zipIndex(buffer);
  const wanted = SERVER + '/' + RELEASE.split(path.sep).join('/') + '/kerberos.node';
  const key = [...entries.keys()].find((name) => plain(name) === wanted);
  if (!key) return fail(['в архиве нет эталонной записи ' + wanted + ' — восстанавливать нечем: ' + show(stock)]);
  const pristine = zipData(buffer, entries.get(key));
  if (sha256(pristine) === current.sha) { say('штатная запись совпадает с архивной: ' + show(stock)); return; }
  fs.writeFileSync(stock, pristine, { mode: 0o644 });
  const restored = recordInfo(stock);
  say('штатная запись восстановлена из архива: ' + show(stock) + (restored.info ? ' · ' + restored.info.platform : ''));
}

// --- укладка собранной записи ---
function stage(options) {
  if (!options.source) return fail(['нужно --source с происхождением сборки (дистрибутив, компилятор, dev-пакеты): без происхождения запись в опись не попадает']);
  const server = serverDirOf(options);
  const origin = options.binary ? path.resolve(options.binary)
    : options.from ? path.join(path.resolve(options.from), RELEASE, 'kerberos.node') : null;
  if (!origin) return fail(['нужно --binary <файл> или --from <дерево с пересобранным пакетом>']);
  if (!fs.existsSync(origin)) return fail(['файла сборки нет: ' + show(origin)]);
  const buffer = fs.readFileSync(origin);
  let info;
  try { info = binaryInfo(buffer); } catch (error) { return fail([error.message]); }
  if (info.os === 'linux' && info.needed && !info.needed.includes('libgssapi_krb5.so.2')) say('подсказка: libgssapi_krb5.so.2 в DT_NEEDED нет — для этого пакета норма (GSSAPI открывается через dlopen), пакет krb5 ставится на машину');
  const dir = path.join(server, RELEASE);
  if (!fs.existsSync(dir)) return fail(['нет каталога сборки пакета: ' + show(dir)]);
  const target = path.join(dir, 'kerberos.' + info.record + '.node');
  if (path.resolve(origin) === path.resolve(target)) return fail(['исходник и цель совпадают: ' + show(target)]);
  // Загрузчик проверяем до записи: отказ не должен оставлять в дереве половину правки.
  const loader = loaderState(server, fs.readFileSync(LOADER_SRC, 'utf8'));
  if (!loader.patchable && loader.state !== 'патч наложен (эталон копии)') return fail(['загрузчик не готов к замене: ' + loader.state + ' — ' + show(loader.file)]);
  fs.writeFileSync(target, buffer, { mode: 0o644 });
  say('запись уложена: ' + show(target));
  say('  ' + describe(info) + ' · sha256 ' + sha256(buffer));
  if (loader.state === 'патч наложен (эталон копии)') say('загрузчик уже эталонный: ' + show(loader.file));
  else { fs.writeFileSync(loader.file, fs.readFileSync(LOADER_SRC, 'utf8'), { mode: 0o644 }); say('загрузчик заменён эталоном: ' + show(loader.file) + ' · sha256 ' + sha256(fs.readFileSync(loader.file)).slice(0, 16) + '…'); }
  restoreStockRecord(dir, options);
  say('');
  say('проверить копию: node .gigacode/mcp/native-overlay.js check');
  say('перепакетить архив поставки и обновить опись: .gigacode/mcp/BUNDLE.md, раздел про нативную запись');
  say('проверка запуска: node tools/kit.js mcp-check --probe; живой Kerberos требует пакет krb5 и билета (kinit или keytab)');
}

// --- перепакетование архива поставки ---
function dosTime(d) { return (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1); }
function dosDate(d) { return ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(); }
function releasePosix() { return RELEASE.split(path.sep).join('/'); }
function treeFiles(server) {
  const dir = path.join(server, RELEASE);
  const list = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((name) => /^kerberos(\.[a-z0-9]+-[a-z0-9]+)?\.node$/.test(name))
      .map((name) => ({ disk: path.join(dir, name), arch: SERVER + '/' + releasePosix() + '/' + name }))
    : [];
  const util = path.join(server, 'node_modules', PKG, 'lib', 'util.js');
  if (fs.existsSync(util)) list.push({ disk: util, arch: SERVER + '/node_modules/' + PKG + '/lib/util.js' });
  return list;
}
// Имя записи обещает платформу — сверяем её с байтами файла до попадания в архив.
function recordNameClash(name, data) {
  const declared = /^kerberos\.([a-z0-9]+-[a-z0-9]+)\.node$/.exec(path.basename(name));
  if (!declared) return null;
  let info;
  try { info = binaryInfo(data); } catch (error) { return 'формат записи не подошёл: ' + error.message; }
  return declared[1] !== info.record && !info.platforms.includes(declared[1])
    ? 'РАСХОЖДЕНИЕ: имя обещает ' + declared[1] + ', в файле ' + info.platform : null;
}
// Тело архива не двигается: новые локальные записи дописываются следом за ним, а центральный каталог
// собирается заново — прежние записи сохраняются дословно, включая поля и байты имён. Заменённая
// запись остаётся в теле неиспользуемым остатком: её блоки никто не перечитывает, каталог на них
// не ссылается.
function repack(options) {
  const file = path.resolve(options.archive || path.join(__dirname, 'localmcp.bundle'));
  const out = path.resolve(options.out || (options.yes ? file : file + '.new'));
  if (out === file && !options.yes) return fail(['перепакетование заменяет архив поставки: нужно --yes, либо укажи --out <файл>']);
  const buffer = fs.readFileSync(file);
  const src = zipIndex(buffer);
  const now = new Date();
  const adds = []; let same = 0;
  for (const item of treeFiles(serverDirOf(options))) {
    const data = fs.readFileSync(item.disk), old = src.entries.get(item.arch);
    if (old) {
      let equal = false;
      try { equal = sha256(zipData(buffer, old)) === sha256(data); } catch (error) { say('прежняя запись не читается, заменяем: ' + item.arch + ' — ' + error.message); }
      if (equal) { same++; continue; }
    }
    const clash = /\.node$/.test(item.arch) ? recordNameClash(item.arch, data) : null;
    if (clash) return fail([clash + ' — ' + item.arch]);
    const template = old || src.entries.get(SERVER + '/' + releasePosix() + '/kerberos.node');
    if (!template) return fail(['в архиве нет записи-образца для нового имени: ' + item.arch]);
    adds.push({ arch: item.arch, data, template, replaced: !!old });
  }
  if (!adds.length) { say('перепакетывать нечего: записи дерева совпадают с архивом (совпало ' + same + ')'); return; }
  const body = buffer.subarray(0, src.start);
  const chunks = [body]; let offset = body.length;
  for (const add of adds) {
    const packed = zlib.deflateRawSync(add.data, { level: 9 });
    const name = Buffer.from(add.arch, 'utf8'), mtime = dosTime(now), mdate = dosDate(now), crc = crc32(add.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(add.template.vneed || 20, 4);
    local.writeUInt16LE(add.template.flags, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(mtime, 10); local.writeUInt16LE(mdate, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(add.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, packed);
    add.meta = { vmade: add.template.vmade, vneed: add.template.vneed, flags: add.template.flags, method: 8, mtime, mdate, crc,
      csize: packed.length, usize: add.data.length, iattr: add.template.iattr, eattr: add.template.eattr, local: offset,
      name, extra: Buffer.alloc(0), comment: Buffer.alloc(0) };
    offset += local.length + name.length + packed.length;
  }
  const replaced = adds.filter((add) => add.replaced), fresh = adds.filter((add) => !add.replaced);
  const central = [...src.entries].map(([key, entry]) => (replaced.find((add) => add.arch === key) || { meta: entry }).meta).concat(fresh.map((add) => add.meta));
  const cdChunks = [];
  for (const e of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(e.vmade, 4); h.writeUInt16LE(e.vneed, 6); h.writeUInt16LE(e.flags, 8);
    h.writeUInt16LE(e.method, 10); h.writeUInt16LE(e.mtime, 12); h.writeUInt16LE(e.mdate, 14); h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.csize, 20); h.writeUInt32LE(e.usize, 24);
    h.writeUInt16LE(e.name.length, 28); h.writeUInt16LE(e.extra.length, 30); h.writeUInt16LE(e.comment.length, 32);
    h.writeUInt16LE(e.iattr, 36); h.writeUInt32LE(e.eattr, 38); h.writeUInt32LE(e.local, 42);
    cdChunks.push(h, e.name, e.extra, e.comment);
  }
  const cd = Buffer.concat(cdChunks);
  const tail = Buffer.alloc(22 + src.comment.length);
  tail.writeUInt32LE(0x06054b50, 0); tail.writeUInt16LE(central.length, 8); tail.writeUInt16LE(central.length, 10);
  tail.writeUInt32LE(cd.length, 12); tail.writeUInt32LE(offset, 16); tail.writeUInt16LE(src.comment.length, 20);
  src.comment.copy(tail, 22);
  const result = Buffer.concat([body, ...chunks.slice(1), cd, tail]);
  if (!result.subarray(0, src.start).equals(body)) return fail(['тело архива не совпало с исходным — правку не отдаём']);
  const again = zipIndex(result);
  if (again.count !== src.count + fresh.length) return fail(['в собранном архиве ' + again.count + ' записей вместо ожидаемых ' + (src.count + fresh.length)]);
  for (const add of adds) {
    const entry = again.entries.get(add.arch);
    if (!entry) return fail(['запись пропала из нового каталога: ' + add.arch]);
    if (!zipData(result, entry).equals(add.data)) return fail(['содержимое записи в собранном архиве не совпало: ' + add.arch]);
  }
  fs.writeFileSync(out, result);
  say('архив: ' + show(file) + ' → ' + show(out));
  say('записей было ' + src.count + ', стало ' + again.count + ' · заменено ' + replaced.length + ', добавлено ' + fresh.length + ' · совпало ' + same);
  for (const add of adds) say('  ' + add.arch + ' · ' + add.data.length + ' байт · sha256 ' + sha256(add.data));
  say('размер ' + result.length + ' байт · sha256 ' + sha256(result));
  say('проверка: node .gigacode/mcp/native-overlay.js check --archive ' + show(out));
  if (out !== file) say('замена архива: повтори с --yes или перенеси файл сам, затем обнови опись');
}

const args = process.argv.slice(2), command = args[0], options = { positional: [] };
for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--server') options.server = args[++i];
  else if (arg === '--binary') options.binary = args[++i];
  else if (arg === '--from') options.from = args[++i];
  else if (arg === '--source') options.source = args[++i];
  else if (arg === '--archive') options.archive = args[++i];
  else if (arg === '--out') options.out = args[++i];
  else if (arg === '--yes') options.yes = true;
  else if (arg === '--help' || arg === '-h') options.help = true;
  else if (arg.startsWith('-')) { console.error(USAGE); process.exitCode = 2; }
  else options.positional.push(arg);
}
if (process.exitCode === 2) process.exit(2);
if (options.help || !command) console.log(USAGE);
else try {
  if (command === 'check') {
    const ready = checkTree(options);
    if (options.archive) { say(''); checkArchive(path.resolve(options.archive)); }
    if (!ready) process.exitCode = 1;
  } else if (command === 'stage') stage(options);
  else if (command === 'repack') repack(options);
  else if (command === 'info') {
    const target = options.binary || options.positional[0];
    if (!target) { console.error(USAGE); process.exitCode = 2; }
    else {
      const file = path.resolve(target);
      printRecord(recordInfo(file), 'запись');
      say('  файл: ' + show(file));
    }
  }
  else { console.error(USAGE); process.exitCode = 2; }
} catch (error) { fail([error.message]); }
