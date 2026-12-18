// Сколько раз знак встречается в строке
const countOf = (line, mark) => line.split(mark).length - 1;

// Разделитель — «;» или «,»: какого больше в первой строке, тот и берём; поровну — запятая
function pickDelimiter(text) {
  const head = text.split(/\r?\n/, 1)[0] || '';
  return countOf(head, ';') > countOf(head, ',') ? ';' : ',';
}

// Разбор CSV. Поле в кавычках читается до закрывающей кавычки целиком: разделители и переводы строк в нём — текст,
// «""» — одна кавычка. Кавычка посреди поля открывает такой же кусок. Перевод строки — LF, CRLF или одиночный CR.
// Строки, где все ячейки пустые или из пробелов, в ответ не попадают.
export function parseCsv(source) {
  return [...csvRecords(source)];
}

// То же построчно: строка таблицы отдаётся сразу, вся таблица в памяти не копится. Так разбирается файл выгрузки ОМА
// до 20 МБ в потоке переезда (server/migration/amo-csv.js): таблица целиком заметно добавила бы к его куче
export function* csvRecords(source) {
  const text = String(source || '').replace(/^\uFEFF/, '');
  const sep = pickDelimiter(text);
  let record = [];
  let field = '';
  const closeField = () => {
    record.push(field);
    field = '';
  };
  // готовая непустая строка таблицы или null
  const closeRecord = () => {
    closeField();
    const done = record.some(value => value.trim()) ? record : null;
    record = [];
    return done;
  };
  const plain = ch => ch !== '"' && ch !== sep && ch !== '\n' && ch !== '\r';
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '"') {
      at++;
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote === -1) throw new Error('Незакрытая кавычка в CSV');
        field += text.slice(at, quote);
        at = quote + 1;
        if (text[at] !== '"') break;
        field += '"';
        at++;
      }
    } else if (ch === sep) {
      closeField();
      at++;
    } else if (ch === '\n' || ch === '\r') {
      at += ch === '\r' && text[at + 1] === '\n' ? 2 : 1;
      const done = closeRecord();
      if (done) yield done;
    } else {
      let stop = at + 1;
      while (stop < text.length && plain(text[stop])) stop++;
      field += text.slice(at, stop);
      at = stop;
    }
  }
  const done = closeRecord();
  if (done) yield done;
}

// Ячейка для выгрузки: всегда в кавычках, кавычка внутри удваивается. Текст, который таблица приняла бы за формулу
// (первый значащий знак «=», «+», «-» или «@»), получает апостроф спереди, пробелы перед ним убираются.
const LOOKS_LIKE_FORMULA = /^[\s\uFEFF]*[=+\-@]/u;
export function quoteCsvCell(value) {
  let text = String(value ?? '');
  if (LOOKS_LIKE_FORMULA.test(text)) text = "'" + text.trimStart();
  return '"' + text.replace(/"/g, '""') + '"';
}

// Потоковая выгрузка CSV: строки берутся из базы пачками по id и сразу уходят в ответ. Следующая пачка —
// только когда сеть приняла предыдущую (событие drain), между пачками сервер отвечает другим запросам. Память не
// растёт с размером базы: раньше 100 000 контактов занимали в памяти 600 МБ разом.
// batch(afterId, limit) → строки по возрастанию id; line(row) → строка CSV без перевода строки.
// Размер пачки — по замеру на 100 000 контактов (три прогона, медиана): 50 строк — 132 МБ и 329 мс,
// 100 — 137 МБ и 275 мс, 250 — 135 МБ и 251 мс, 500 — 138 МБ и 248 мс, 750 — 149 МБ, 1 000 — 175 МБ.
// Выбрано 500: по памяти и скорости 250 и 500 равны в пределах погрешности; мельче — лишние обращения
// к базе, крупнее — растёт память.
export const CSV_BATCH = 500;
export async function streamCsv(res, { filename, header, batch, line }) {
  let closed = false;
  res.on('close', () => (closed = true));
  res.status(200);
  res.type('text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('Cache-Control', 'no-store');
  // ждём, пока сеть примет кусок (drain) или клиент уйдёт (close); подписки снимаем, чтобы не копились
  const send = chunk =>
    res.write(chunk)
      ? Promise.resolve()
      : new Promise(resolve => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.on('drain', done);
          res.on('close', done);
        });
  await send('﻿' + header.join(','));
  let after = 0;
  for (;;) {
    if (closed) return;
    const rows = batch(after, CSV_BATCH);
    if (!rows.length) break;
    await send('\r\n' + rows.map(line).join('\r\n'));
    after = rows[rows.length - 1].id;
    if (rows.length < CSV_BATCH) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  res.end();
}
