// Строки «• пункт», «- пункт», «* пункт» из текста задачи уходят в пункты чек-листа.
// Пределы те же, что на сервере: до 50 пунктов, каждый до 300 знаков.
export const MAX_ITEMS = 50;
export const MAX_ITEM_LENGTH = 300;

const BULLET = /^\s*[•*-]\s+(.*)$/;
// пункт — обычный текст: разметка жирного **…** и курсива _…_ из поля задачи снимается
const plain = text =>
  text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/(^|[^\p{L}\p{N}_])_(.+?)_(?![\p{L}\p{N}_])/gu, '$1$2');

export function splitBullets(text) {
  const keep = [];
  const items = [];
  for (const line of String(text || '').split('\n')) {
    const match = BULLET.exec(line);
    if (!match) {
      if (line.trim()) keep.push(line);
      continue;
    }
    const item = plain(match[1]).trim().slice(0, MAX_ITEM_LENGTH);
    if (item && items.length < MAX_ITEMS) items.push(item);
  }
  // текст без маркеров возвращаем как есть, пустые строки внутри него не трогаем
  return { text: items.length ? keep.join('\n') : String(text || ''), items };
}
