// В полном отчёте на 200 000 сделок больше 20 МБ JSON. Целая строка с кириллицей
// удваивала размер ответа в куче ещё до преобразования в UTF-8. Собираем большие
// списки порциями. Строки, названия ключей и числа по-прежнему кодирует JSON.stringify.
export function reportBytes(report) {
  const chunks = [];
  // Группируем и мелкие фрагменты, чтобы при множестве причин отказа не создавать
  // по отдельному буферу для каждого имени поля и разделителя.
  let pending = '';
  function append(text) {
    pending += text;
    if (pending.length >= 32768) {
      chunks.push(Buffer.from(pending));
      pending = '';
    }
  }
  function rows(list) {
    append('[');
    for (let i = 0; i < list.length; i += 512) {
      const part = JSON.stringify(list.slice(i, i + 512));
      append((i ? ',' : '') + part.slice(1, -1));
    }
    append(']');
  }
  function object(value, writers) {
    let comma = '';
    append('{');
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      append(comma + JSON.stringify(key) + ':');
      comma = ',';
      if (Object.hasOwn(writers, key)) writers[key](item);
      else append(JSON.stringify(item));
    }
    append('}');
  }
  function reasons(items) {
    append('[');
    items.forEach((item, i) => {
      if (i) append(',');
      object(item, { deals: rows });
    });
    append(']');
  }
  object(report, { control: rows, abandoned: rows, lost_reasons: x => object(x, { items: reasons }) });
  if (pending) chunks.push(Buffer.from(pending));
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
