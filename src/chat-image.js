// today CRM: скриншот из буфера в окне чата. PNG с экрана Retina
// весит 3–8 МБ: браузер до загрузки уменьшает картинку больше 1 МБ до 2560 px по длинной стороне и пересжимает.
// Формат — JPEG (решение принято при проектировании): сервер признаёт картинкой только PNG и JPEG (server/image-clean.js), WebP лёг бы
// обычным файлом без превью, и мессенджер получил бы документ вместо фото. Прозрачное — на белом фоне. Не влезло
// в 1 МБ — качество ниже, потом размер меньше. Картинка до 1 МБ уходит как есть
import { t } from './i18n.js';

export const SHOT_MAX_BYTES = 1024 * 1024;
export const SHOT_MAX_SIDE = 2560;
const QUALITY = [0.85, 0.72, 0.6];

const pad = n => String(n).padStart(2, '0');
// «Скриншот 10:22.png»: имя из буфера (image.png, пусто) заменяем временем вставки
export function pastedName(file, now = new Date()) {
  if (file.name && file.name !== 'image.png') return file;
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  return new File([file], t('Скриншот {0}.{1}', { 0: `${pad(now.getHours())}:${pad(now.getMinutes())}`, 1: ext }), {
    type: file.type || 'image/png',
  });
}

const toBlob = (canvas, quality) => new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));

export async function shrinkImage(file, { maxBytes = SHOT_MAX_BYTES, maxSide = SHOT_MAX_SIDE } = {}) {
  if (file.size <= maxBytes || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(file.type)) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file; // браузер не разобрал картинку: уйдёт как есть, сервер проверит сам
  }
  let scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  let blob = null;
  for (let step = 0; step < 8; step++) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    // прозрачное (тень окна на скриншоте macOS) — на белом: цвет из токена --text-inverse, он белый в обеих темах
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--text-inverse').trim() || 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await toBlob(canvas, QUALITY[Math.min(step, QUALITY.length - 1)]);
    if (!blob || blob.size <= maxBytes) break;
    if (step >= QUALITY.length - 1) scale *= 0.8;
  }
  bitmap.close?.();
  if (!blob || blob.size >= file.size) return file;
  return new File([blob], file.name.replace(/\.[a-z0-9]+$/i, '') + '.jpg', { type: 'image/jpeg' });
}
