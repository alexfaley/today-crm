// today CRM: загрузка файла во вложения записи (сделка, контакт, компания). Файл уходит как есть, имя и тип — в
// заголовках; сервер пересохраняет картинки и проверяет размер. Ошибка сервера возвращается его текстом.
import { t as tr } from './i18n.js';
import { appPath } from './app-base.js';

export const MAX_FILE_BYTES = 15 * 1024 * 1024;

// один файл; ответ сервера — запись вложения ({ id, … })
export async function uploadAttachment(entityType, entityId, file) {
  const response = await fetch(appPath(`/api/attachments/${entityType}/${entityId}`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-file-name': encodeURIComponent(file.name),
      'x-file-type': file.type || 'application/octet-stream',
    },
    body: file,
  });
  // тело ошибки может быть не JSON (прокси, обрыв) — тогда текст ошибки по коду ответа
  const saved = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(saved.error || tr('Файл не загрузился: {0}', { 0: response.status }));
  return saved;
}

// файлы и скриншоты к записи в ленте сделки (задача, примечание, коммуникация) — сначала во вложения сделки
export async function uploadDealFiles(dealId, files) {
  const ids = [];
  for (const file of files) ids.push((await uploadAttachment('deal', dealId, file)).id);
  return ids;
}

// вставленный скриншот приходит как image.png или без имени — даём понятное имя со временем
export function namePasted(file) {
  if (file.name && file.name !== 'image.png') return file;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  return new File([file], tr('скриншот-{0}.png', { 0: stamp }), { type: file.type || 'image/png' });
}
