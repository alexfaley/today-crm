// День отправки — по Москве. Даже без предела считаем расход: смена настроек не должна обнулять его.
import { CommsError } from './errors.js';

export const DAILY_JOIN = `LEFT JOIN messenger_daily d ON d.integration_id=l.id AND d.day=date('now','+3 hours')`;
export const dailyBalance = link =>
  link.daily_limit == null
    ? {}
    : {
        daily_limit: link.daily_limit,
        remaining: Math.max(0, link.daily_limit - (link.sent ?? 0)),
      };

// Один оператор и для первой, и для очередной отправки. Вызывать в транзакции создания сообщений:
// при отказе откатывается вся пачка, при ошибке записи или постановки вебхука — и занятые места.
export function reserveMessages(db, linkId, count, at = new Date()) {
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('Укажите положительное целое число сообщений');
  const result = db
    .prepare(
      `INSERT INTO messenger_daily (integration_id,day,sent)
    SELECT id,date(@at,'+3 hours'),@count FROM integration_links
    WHERE id=@id AND kind='messaging' AND (daily_limit IS NULL OR @count<=daily_limit)
    ON CONFLICT(integration_id,day) DO UPDATE SET sent=sent+excluded.sent
    WHERE NOT EXISTS (SELECT 1 FROM integration_links WHERE id=@id AND daily_limit<sent+excluded.sent)`,
    )
    .run({ id: linkId, count, at: at.toISOString() });
  if (!result.changes)
    throw new CommsError(429, 'Дневной лимит сообщений аккаунта исчерпан. Он обновится в 00:00 по Москве.');
}
