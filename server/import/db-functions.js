// Функции базы, которые нужны триггерам и запросам загрузки в любом подключении (поток записи, тесты): автор правки
// и «тихий» режим для триггеров истории (crm_actor, crm_quiet), строчные буквы как в браузере (ru_lower), ключ поиска
// того же человека (match_key). У потока свои копии: функции основного потока ему не достаются.
import { lower, matchKey } from './sheet.js';
import { registerDuplicateFunctions } from '../duplicate-guard.js';

export function registerImportFunctions(db, { actor = null, quiet = false } = {}) {
  db.function('crm_actor', { deterministic: false }, () => actor);
  db.function('crm_quiet', { deterministic: false }, () => (quiet ? 1 : 0));
  db.function('ru_lower', { deterministic: true }, raw => (raw == null ? '' : lower(raw)));
  db.function('match_key', { deterministic: true }, raw => matchKey(raw));
  // триггеры защиты от дублей (server/duplicate-guard.js) на контактах и компаниях
  registerDuplicateFunctions(db);
}
