// Пароли сотрудников: scrypt (N=16384, r=8, p=1, 64 байта), соль — hex-строка, хранится «соль:хеш». Модуль без побочных
// действий: его грузят и сервер (server/core.js отдаёт те же функции), и поток переезда, которому нельзя открывать базу
// через core.js. Копия формата на Python — hash_password() в tools/import/amo_load.py.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const hashPassword = password => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
};
export const verifyPassword = (password, stored) => {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const computed = scryptSync(password, salt, 64);
  const saved = Buffer.from(hash, 'hex');
  return saved.length === computed.length && timingSafeEqual(saved, computed);
};
