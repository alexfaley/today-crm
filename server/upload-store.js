// today CRM: запись загруженного файла на диск и в attachments — одна для файлов сделки, контакта и компании
// (server/routes/files.js) и для вложений писем от почтового мостика (server/comms/mail-files.js). Имя файла — без пути
// и управляющих символов, до 255 знаков; картинка определяется по содержимому: PNG и JPEG пересохраняются (от файла
// остаются только пиксели), любая другая «картинка», HTML, XML и скрипты ложатся обычным файлом
// application/octet-stream — скачать можно, показать в CRM нельзя. Файл на диске — случайное имя в uploadDir
import { randomBytes } from 'node:crypto';
import { statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, uploadDir } from './core.js';
import { cleanImage, imageKind, ImageBusyError, previewName } from './image-clean.js';

export class UploadError extends Error {
  constructor(status, message, retryAfter = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// имя файла из заголовка X-File-Name (encodeURIComponent): последняя часть пути, без управляющих символов. Пусто или
// длиннее 255 — null
export function uploadName(raw) {
  let name;
  try {
    name = decodeURIComponent(String(raw || ''));
  } catch {
    return null;
  }
  name = name
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex -- управляющие символы из имени файла убираем намеренно
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return name && name.length <= 255 ? name : null;
}

// содержимое и тип файла для записи: картинка пересохранена, опасный тип — octet-stream
export async function cleanUpload(body, mimeHint) {
  let mime = String(mimeHint || '').slice(0, 120) || 'application/octet-stream';
  if (imageKind(body)) {
    try {
      const clean = await cleanImage(body);
      return { body: clean.buffer, mime: clean.mime, preview: clean.preview };
    } catch (error) {
      if (error instanceof ImageBusyError) throw new UploadError(429, error.message, 5);
      throw new UploadError(400, 'Картинка повреждена или слишком большая');
    }
  }
  if (/^image\//i.test(mime) || /html|xml|javascript/i.test(mime)) mime = 'application/octet-stream';
  return { body, mime, preview: null };
}

// файл на диск и строка attachments; insert(row) пишет строку и делает остальное в той же транзакции вызывающего
// (событие, ссылка в письме). Ошибка записи строки — файл с диска убирается. Ответ — что вернул insert
export function storeUpload({ body, preview }, insert) {
  // Оставляем место журналу SQLite, чтобы после отказа можно было войти и удалить файлы.
  if (process.env.TODAY_CRM_COMPANY_DISK === '1') {
    const space = statfsSync(uploadDir);
    if (body.length + (preview?.length || 0) + 8 * 1024 ** 2 > space.bavail * space.bsize)
      throw Object.assign(new Error('Недостаточно места для вложения'), { code: 'ENOSPC' });
  }
  const stored = randomBytes(24).toString('hex');
  const write = (name, bytes) => {
    const path = resolve(uploadDir, name);
    try {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // При нехватке места на диске может остаться часть файла.
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
        try {
          unlinkSync(path);
        } catch {
          // Не хватило места даже на создание файла.
        }
      }
      throw error;
    }
  };
  write(stored, body);
  // уменьшенная копия для ленты — рядом с файлом; не записалась — сделается при показе
  if (preview)
    try {
      write(previewName(stored), preview);
    } catch {
      // превью необязательно
    }
  try {
    return insert(stored);
  } catch (error) {
    unlinkSync(resolve(uploadDir, stored));
    try {
      unlinkSync(resolve(uploadDir, previewName(stored)));
    } catch {
      // превью могло и не записаться
    }
    throw error;
  }
}

export const INSERT_ATTACHMENT_SQL =
  'INSERT INTO attachments (entity_type,entity_id,user_id,filename,mime_type,byte_size,stored_name) VALUES (?,?,?,?,?,?,?)';
export const insertAttachment = ({ type, id, userId, filename, mime, size, stored }) =>
  Number(db.prepare(INSERT_ATTACHMENT_SQL).run(type, id, userId, filename, mime, size, stored).lastInsertRowid);
