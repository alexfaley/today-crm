// Журнал неудачных входов для fail2ban (docs/admin/fail2ban.md, contrib/fail2ban/). Одна строка на неудачу:
//   today-crm: auth_fail ip=<адрес> where=login|invite|setup
// Почты и токена в строке нет — только адрес клиента (req.ip: при TRUST_PROXY — из X-Forwarded-For, поэтому
// доверять прокси можно только своему). Строка уходит в stdout (журнал контейнера, journald), а при AUTH_LOG_FILE ещё
// дописывается в этот файл с отметкой времени ISO в начале — её разбирает datepattern фильтра. Ошибка записи файла
// запрос не ломает: вход отвечает как обычно, строка остаётся в stdout.
import { appendFile, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const PLACES = new Set(['login', 'invite', 'setup']);
// адрес IPv4 или IPv6 без лишнего; «::ffff:1.2.3.4» — как IPv4, чтобы бан ложился на тот же адрес. Иное (подделанный
// X-Forwarded-For, пусто) — «-»: строку видно, но фильтр fail2ban её не разберёт и никого не забанит
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-f:]+$/i;
export function cleanIp(raw) {
  const ip = String(raw ?? '').replace(/^::ffff:/i, '');
  if (IPV4.test(ip)) return ip;
  if (IPV6.test(ip) && ip.includes(':') && ip.length <= 39) return ip.toLowerCase();
  return '-';
}

export const authFailLine = (ip, where) => `today-crm: auth_fail ip=${cleanIp(ip)} where=${where}`;

let dirReady = null;
let warned = false;
function writeFileLine(file, line) {
  try {
    if (dirReady !== file) {
      mkdirSync(dirname(file), { recursive: true });
      dirReady = file;
    }
  } catch {
    // папку не создать — попробуем дописать всё равно, ошибку поймает appendFile
  }
  // дописывается открытием файла на каждую строку: после ротации (logrotate) запись идёт в новый файл
  appendFile(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o640 }, error => {
    if (error && !warned) {
      warned = true;
      console.error(
        `today-crm: AUTH_LOG_FILE не пишется (${error.code || error.message}), строки входа — только в stdout`,
      );
    }
  });
}

// неудачный вход, приглашение или первая настройка: строка журнала. where — login | invite | setup
export function authFail(req, where) {
  if (!PLACES.has(where)) throw new Error('Неизвестное место входа: ' + where);
  const line = authFailLine(req?.ip, where);
  console.log(line);
  const file = process.env.AUTH_LOG_FILE;
  if (file) writeFileLine(file, line);
}
