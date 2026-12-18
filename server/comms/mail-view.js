// Поля письма для браузера: без зависимостей — модуль берёт server/access/present.js, а его грузят и потоки
// отчётов и поиска. meta_json письма (server/comms/mail.js) → { from, to, cc }, адрес — { name, address }
// адреса { name, address }; без контактных данных адрес «скрыто», имя остаётся
export function mailView(metaJson, hide, hidden) {
  let meta;
  try {
    meta = metaJson ? JSON.parse(metaJson) : null;
  } catch {
    meta = null;
  }
  if (!meta || typeof meta !== 'object') return null;
  const one = item =>
    item && typeof item === 'object'
      ? { name: typeof item.name === 'string' ? item.name : '', address: hide ? hidden : String(item.address || '') }
      : null;
  const many = list => (Array.isArray(list) ? list.map(one).filter(Boolean) : []);
  return { from: one(meta.from), to: many(meta.to), cc: many(meta.cc) };
}
