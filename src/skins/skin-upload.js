// today CRM: загрузка своего скина. Автор присылает архив ZIP
// со skin.json и картинками или сами файлы. Браузер разбирает архив, проверяет скин теми же правилами, что и сервер
// (src/skins/skin-check.js), и отправляет одним телом только нужные картинки: [4 байта длины описи][опись][файлы].
// Сервер проверяет всё заново и пересохраняет картинки (server/skin-bundle.js, server/routes/skins.js).
import { t } from '../i18n.js';
import { appPath } from '../app-base.js';
import { checkSkin, isBackdropName, isImageName } from './skin-check.js';

const ZIP_MAX = 10 * 1024 * 1024; // архив, распакованное и весь скин — не больше, чем принимает сервер
const ENTRIES_MAX = 64;
const PNG_MAX = 1024 * 1024;
const BACKDROP_MAX = 2 * 1024 * 1024;

class SkinFileError extends Error {}
const bad = message => {
  throw new SkinFileError(message);
};
const baseName = path => path.split('/').pop();
const skinFiles = skin => [...new Set([skin.logo, ...Object.values(skin.icons || {}), skin.backdrop].filter(Boolean))];

// распаковать записанный в ZIP поток deflate; больше limit — ошибка (архив-бомба)
async function inflate(bytes, limit) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      bad(t('Распакованный архив скина больше 10 МБ'));
    }
    parts.push(value);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

// ZIP → Map<имя без папок, () => Promise<Uint8Array>>: файлы распаковываются только те, что нужны скину
function readZip(buffer) {
  const view = new DataView(buffer);
  let end = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--)
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) bad(t('Это не архив ZIP'));
  const count = view.getUint16(end + 10, true);
  if (count > ENTRIES_MAX) bad(t('В архиве скина больше {0} файлов', { 0: ENTRIES_MAX }));
  let at = view.getUint32(end + 16, true);
  const entries = new Map();
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.byteLength || view.getUint32(at, true) !== 0x02014b50) bad(t('Архив скина повреждён'));
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    if (at + 46 + nameLength > buffer.byteLength) bad(t('Архив скина повреждён'));
    const skip = nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const path = decoder.decode(new Uint8Array(buffer, at + 46, nameLength));
    at += 46 + skip;
    const name = baseName(path);
    // папки, служебные файлы macOS и скрытые файлы пропускаем
    if (!name || path.endsWith('/') || path.startsWith('__MACOSX/') || name.startsWith('.')) continue;
    if (entries.has(name)) bad(t('В архиве два файла {0}', { 0: name }));
    entries.set(name, async () => {
      if (local + 30 > buffer.byteLength || view.getUint32(local, true) !== 0x04034b50) bad(t('Архив скина повреждён'));
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (start + packed > buffer.byteLength) bad(t('Архив скина повреждён'));
      const raw = new Uint8Array(buffer, start, packed);
      if (method === 0) return raw;
      if (method === 8) return inflate(raw, Math.min(ZIP_MAX, size || ZIP_MAX));
      bad(t('Архив сжат неизвестным способом: пересоберите его обычным ZIP'));
    });
  }
  return entries;
}

// выбранные файлы → { skin (исходный skin.json), files: Map<имя, Uint8Array> }; ошибки — список понятных строк
export async function readSkinUpload(fileList) {
  try {
    const list = [...fileList];
    if (!list.length) bad(t('Выберите архив скина или файлы'));
    let entries;
    const zip = list.find(file => /\.zip$/i.test(file.name));
    if (zip) {
      if (list.length > 1) bad(t('Выберите один архив ZIP или файлы скина без архива'));
      if (zip.size > ZIP_MAX) bad(t('Архив скина больше 10 МБ'));
      entries = readZip(await zip.arrayBuffer());
    } else {
      if (list.length > ENTRIES_MAX) bad(t('Файлов больше {0}', { 0: ENTRIES_MAX }));
      entries = new Map(list.map(file => [file.name, async () => new Uint8Array(await file.arrayBuffer())]));
    }
    const jsons = [...entries.keys()].filter(name => /\.json$/i.test(name));
    if (jsons.length !== 1) bad(t('Нужен один файл скина skin.json'));
    let raw;
    try {
      raw = JSON.parse(new TextDecoder().decode(await entries.get(jsons[0])()));
    } catch (error) {
      if (error instanceof SkinFileError) throw error;
      bad(t('Файл {0} не читается: проверьте запятые и кавычки', { 0: jsons[0] }));
    }
    const checked = checkSkin(raw);
    if (!checked.ok) return { errors: checked.errors };
    const files = new Map();
    const errors = [];
    for (const name of skinFiles(checked.skin)) {
      const read = entries.get(name);
      if (!read) {
        errors.push(t('Нет картинки {0}: положите её рядом с файлом скина', { 0: name }));
        continue;
      }
      const bytes = await read();
      const png = isImageName(name);
      if (bytes.length > (png ? PNG_MAX : BACKDROP_MAX))
        errors.push(png ? t('{0}: картинка больше 1 МБ', { 0: name }) : t('{0}: подложка больше 2 МБ', { 0: name }));
      else if (!(png || isBackdropName(name))) errors.push(t('{0}: неизвестная картинка', { 0: name }));
      else files.set(name, bytes);
    }
    // на сервер уходит исходный skin.json: проверенный вид (градиент уже строкой CSS) повторную проверку не пройдёт
    const total = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
    if (total > ZIP_MAX) errors.push(t('Скин с картинками больше 10 МБ'));
    return errors.length ? { errors } : { skin: raw, files };
  } catch (error) {
    if (error instanceof SkinFileError) return { errors: [error.message] };
    throw error;
  }
}

// отправить проверенный скин; ответ — скин, который сохранил сервер
export async function sendSkin(skin, files) {
  const manifest = new TextEncoder().encode(
    JSON.stringify({ skin, files: [...files].map(([name, bytes]) => ({ name, size: bytes.length })) }),
  );
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, manifest.length);
  const response = await fetch(appPath('/api/me/custom-skin'), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Blob([head, manifest, ...files.values()]),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || t('Скин не загрузился: {0}', { 0: response.status }));
  return data.skin;
}
