// today CRM: цвета тегов в браузере. Загружаются один раз после входа (main.jsx), меняются
// из палитры в карточке сделки и в «Управлении тегами». Тег показывается с цветной полоской слева (вариант В);
// серый цвет — «неактуальный», тег приглушён.
import { useSyncExternalStore } from 'react';
import { isMutedColor } from './color-palette.js';

let colors = {};
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn());
export const tagKey = tag =>
  String(tag || '')
    .trim()
    .toLocaleLowerCase('ru-RU');

export async function loadTagColors(api) {
  try {
    colors = (await api('/tag-colors')) || {};
    emit();
  } catch {
    // без цветов теги просто белые
  }
}
// новый цвет виден сразу; сервер не сохранил — прежние цвета возвращаются, ошибка уходит вызвавшему
export async function saveTagColor(api, tag, color) {
  const before = colors;
  colors = { ...colors };
  if (color) colors[tagKey(tag)] = color;
  else delete colors[tagKey(tag)];
  emit();
  try {
    colors = (await api('/tag-colors', { method: 'PUT', body: { tag, color: color || '' } })) || colors;
  } catch (error) {
    colors = before;
    throw error;
  } finally {
    emit();
  }
}
const subscribe = fn => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useTagColors = () => useSyncExternalStore(subscribe, () => colors);
// класс и стиль тега: полоска цвета слева, серый — приглушённый
export const tagLook = (map, tag) => {
  const color = map[tagKey(tag)];
  return color
    ? { className: ' has-color' + (isMutedColor(color) ? ' is-muted' : ''), style: { '--tag-color': color } }
    : { className: '', style: undefined };
};
