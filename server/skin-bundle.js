// today CRM: свой скин сотрудника («загрузить скин» в настройках). Браузер присылает
// одним телом скин и картинки без ZIP на сервере: [4 байта — длина описи][опись JSON][байты файлов подряд].
// Опись: { skin: <файл скина>, files: [{ name, size }] }. Здесь только разбор и проверка; картинки пересохраняет
// server/image-clean.js, кладёт маршрут server/routes/skins.js.
import { checkSkin, isBackdropName, isImageName } from '../src/skins/skin-check.js';
import { imageKind } from './image-clean.js';

export const MANIFEST_MAX = 64 * 1024;
export const PNG_MAX = 1024 * 1024; // логотип и значки — до 1 МБ каждая
export const BACKDROP_MAX = 2 * 1024 * 1024; // подложка — фото JPEG до 2 МБ
// весь скин: логотип и шесть значков по 1 МБ и подложка 2 МБ — 9 МБ, с запасом 10 МБ
export const BUNDLE_MAX = 10 * 1024 * 1024;
// тело запроса: 4 байта длины, опись и картинки
export const BODY_MAX = BUNDLE_MAX + MANIFEST_MAX + 4;
const FILES_MAX = 16;

class BundleError extends Error {}
export const isBundleError = error => error instanceof BundleError;
const bad = message => {
  throw new BundleError(message);
};

// имена картинок, на которые ссылается проверенный скин: логотип, значки меню, подложка
export const skinFiles = skin => [
  ...new Set([skin.logo, ...Object.values(skin.icons || {}), skin.backdrop].filter(Boolean)),
];

// Buffer → { skin, files: Map<имя, Buffer> } только с картинками скина; ошибка — BundleError с понятным текстом
export function readSkinBundle(body) {
  if (!Buffer.isBuffer(body) || body.length < 4) bad('Пришёл пустой файл скина');
  if (body.length > BODY_MAX) bad('Скин с картинками больше 10 МБ');
  const size = body.readUInt32BE(0);
  if (!size || size > MANIFEST_MAX || 4 + size > body.length) bad('Файл скина повреждён');
  let manifest;
  try {
    manifest = JSON.parse(body.toString('utf8', 4, 4 + size));
  } catch {
    bad('Файл скина повреждён');
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files) || manifest.files.length > FILES_MAX)
    bad('Файл скина повреждён');
  const checked = checkSkin(manifest.skin);
  if (!checked.ok) bad(checked.errors.slice(0, 5).join('; '));
  // нарезка тела по описи: размеры целые, сумма сходится до байта, имена — только допустимые имена картинок
  const parts = new Map();
  let at = 4 + size;
  for (const file of manifest.files) {
    const name = file?.name;
    if (!(isImageName(name) || isBackdropName(name)) || parts.has(name)) bad('Файл скина повреждён');
    if (!Number.isInteger(file.size) || file.size < 1 || at + file.size > body.length) bad('Файл скина повреждён');
    parts.set(name, body.subarray(at, at + file.size));
    at += file.size;
  }
  if (at !== body.length) bad('Файл скина повреждён');
  const files = new Map();
  for (const name of skinFiles(checked.skin)) {
    const buffer = parts.get(name);
    if (!buffer) bad(`Нет картинки ${name}: положите её рядом с файлом скина`);
    const png = isImageName(name);
    if (imageKind(buffer) !== (png ? 'png' : 'jpeg'))
      bad(png ? `${name}: нужна картинка PNG` : `${name}: подложка — фото JPEG`);
    if (buffer.length > (png ? PNG_MAX : BACKDROP_MAX))
      bad(png ? `${name}: картинка больше 1 МБ` : `${name}: подложка больше 2 МБ`);
    files.set(name, buffer);
  }
  return { skin: checked.skin, files };
}
