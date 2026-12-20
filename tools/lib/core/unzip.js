const fs = require('node:fs');
const zlib = require('node:zlib');

// Чтение zip передачи без внешних программ: записи берутся из центрального каталога,
// содержимое проверяется по CRC. Поддерживаются deflate и store, что даёт наш архив.
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function directory(data) {
  let end = -1;
  for (let i = data.length - 22; i >= 0 && i >= data.length - 22 - 0xffff; i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('Архив передачи повреждён: нет конца каталога');
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(at) !== 0x02014b50) throw new Error('Архив передачи повреждён: неверная запись каталога');
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    const packed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    entries.push({ name: data.toString('utf8', at + 46, at + 46 + nameLength), method, crc, packed, size, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// Путь разворачивается внутри папки: имя с «/» или «..» не выводит файл за её пределы.
function safe(root, name) {
  const target = require('node:path').resolve(root, name);
  if (!target.startsWith(require('node:path').resolve(root) + require('node:path').sep)) throw new Error('Небезопасное имя в архиве передачи: ' + name);
  return target;
}

function unpack(file, folder, validateNames) {
  const data = fs.readFileSync(file);
  const entries = directory(data);
  if (validateNames) validateNames(entries.map(entry => entry.name));
  const written = [];
  for (const entry of entries) {
    const nameLength = data.readUInt16LE(entry.local + 26);
    const extraLength = data.readUInt16LE(entry.local + 28);
    const from = entry.local + 30 + nameLength + extraLength;
    const body = data.subarray(from, from + entry.packed);
    if (entry.method !== 0 && entry.method !== 8) throw new Error('Запись архива передачи сжата неподдерживаемым способом: ' + entry.name);
    const raw = entry.method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    if (raw.length !== entry.size || crc32(raw) !== entry.crc) throw new Error('Содержимое архива передачи не совпадает с записью: ' + entry.name);
    if (entry.name.endsWith('/')) continue;
    const target = safe(folder, entry.name);
    fs.mkdirSync(require('node:path').dirname(target), { recursive: true });
    fs.writeFileSync(target, raw);
    written.push(entry.name);
  }
  return written;
}

module.exports = { unpack, crc32 };
