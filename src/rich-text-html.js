// today CRM: текст с пометками (**жирный**, _курсив_, строки «• пункт») → HTML для показа (RichText.jsx) и обратно
// (toMarkdown — поле RichInput). Всё введённое экранируется, в HTML попадают только наши теги: div, br, ul, li, b, i.
// Проверка — tests/rich-text-html.test.js.
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const BOLD = /\*\*([^*\n]+?)\*\*/g,
  ITALIC = /(^|[\s(«"])_([^_\n]+?)_(?=[\s).,!?:;»"]|$)/g;
const inline = s => esc(s).replace(BOLD, '<b>$1</b>').replace(ITALIC, '$1<i>$2</i>');

// текст с пометками → безопасный HTML (всё экранируется, теги только наши)
export function toHtml(text) {
  const lines = String(text || '').split('\n'),
    out = [];
  let list = false;
  for (const line of lines) {
    const item = /^\s*[•\-*]\s+(.*)$/.exec(line);
    if (item) {
      if (!list) {
        out.push('<ul>');
        list = true;
      }
      out.push(`<li>${inline(item[1])}</li>`);
      continue;
    }
    if (list) {
      out.push('</ul>');
      list = false;
    }
    out.push(line.trim() ? `<div>${inline(line)}</div>` : '<div><br></div>');
  }
  if (list) out.push('</ul>');
  return out.join('');
}

// текст задачи одной строкой для списков (строка «Задач», карточка линии, быстрое окно, телефон): пустые строки
// выпадают, «• » остаётся, строки через пробел; в HTML только <b> и <i>
export function inlineHtml(text) {
  return String(text || '')
    .split('\n')
    .filter(line => line.trim())
    .map(inline)
    .join(' ');
}

// текст без пометок ** и _…_ — для подсказок (title), aria-label и подписи события в календаре
export function plainText(text) {
  return String(text || '')
    .replace(BOLD, '$1')
    .replace(ITALIC, '$1$2');
}

// HTML редактируемого поля → текст с пометками. Работает с любым деревом узлов (nodeType, tagName, childNodes,
// children, getAttribute, nodeValue) — тест гоняет его без браузера
export function toMarkdown(root) {
  const lines = [];
  let cur = '';
  const flush = () => {
    lines.push(cur);
    cur = '';
  };
  const walk = node => {
    if (node.nodeType === 3) {
      cur += node.nodeValue.replace(/\u00a0/g, ' ');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === 'BR') {
      flush();
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      if (cur) flush();
      for (const li of node.children) {
        cur = '• ';
        [...li.childNodes].forEach(walk);
        flush();
      }
      return;
    }
    const bold =
      tag === 'B' || tag === 'STRONG' || /font-weight:\s*(bold|[6-9]00)/.test(node.getAttribute('style') || '');
    const ital = tag === 'I' || tag === 'EM' || /font-style:\s*italic/.test(node.getAttribute('style') || '');
    const block = tag === 'DIV' || tag === 'P';
    if (block && cur) flush();
    const start = cur.length,
      startLines = lines.length;
    [...node.childNodes].forEach(walk);
    if ((bold || ital) && cur.length > start) {
      const inner = cur.slice(start);
      const t = inner.trim();
      if (t) {
        const lead = inner.slice(0, inner.indexOf(t)),
          tail = inner.slice(inner.indexOf(t) + t.length);
        cur = cur.slice(0, start) + lead + (bold ? `**${t}**` : `_${t}_`) + tail;
      }
    }
    // блок закрывает строку, если в нём остался текст или он пустой; <div><br></div> строку уже закрыл своим <br> —
    // второй flush удваивал пустые строки при каждой правке
    if (block && (cur || lines.length === startLines)) flush();
  };
  [...root.childNodes].forEach(walk);
  if (cur) flush();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n').replace(/\*\*\*\*/g, '');
}
