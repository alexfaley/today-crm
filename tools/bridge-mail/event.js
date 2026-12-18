// Размер события письма для CRM. CRM принимает тело POST /api/v1/messages до 64 КБ байтов (413 — больше). Длинная
// цепочка писем по-русски легко больше: 60 000 знаков кириллицы — около 120 КБ в UTF-8. Мостик укладывает событие
// в MAX_EVENT_BYTES (запас на кавычки и прочие поля JSON до предела CRM): письмо только из HTML сначала становится
// текстом по тем же правилам, что у CRM (server/comms/mail.js htmlToText), затем текст режется по байтам и в конце
// появляется пометка TRIM_MARK. Письмо целиком остаётся в ящике.

export const MAX_EVENT_BYTES = 60_000;
export const TRIM_MARK = '\n\n… (письмо обрезано, целиком — в почтовом ящике)';

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  laquo: '«',
  raquo: '»',
  mdash: '—',
};
const decodeEntities = text =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? all;
    const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
  });

// HTML → простой текст: скрипты, стили и комментарии убираются целиком, переводы строк — на месте блоков
export function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .slice(0, 2_000_000)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)\s*>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '• ')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const size = event => Buffer.byteLength(JSON.stringify(event));

// первые n знаков без половины суррогатной пары (эмодзи не рвётся)
const head = (text, n) => {
  const code = text.charCodeAt(n - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
};

// событие в пределах budget байтов JSON или null, если без текста оно всё равно больше (заголовки письма огромны)
export function fitEvent(event, budget = MAX_EVENT_BYTES) {
  if (size(event) <= budget) return event;
  let fitted = event;
  if (typeof event.html === 'string' && event.html) {
    const { html, ...rest } = event;
    fitted = { ...rest, text: htmlToText(html) };
    if (size(fitted) <= budget) return fitted;
  }
  const text = String(fitted.text || '');
  const cut = n => ({ ...fitted, text: head(text, n) + TRIM_MARK });
  if (size(cut(0)) > budget) return null;
  // наибольшая длина текста, при которой событие укладывается: двоичный поиск по числу знаков
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (size(cut(middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}
