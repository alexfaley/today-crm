// Ворота записи: пока поток загрузки держит транзакцию, запросы записи (POST, PATCH, PUT, DELETE
// к /api/) ждут её конца асинхронно, не дольше waitMs (90 секунд по умолчанию), затем 503 с Retry-After. Чтения идут как
// обычно (WAL). Ждущий запрос, чей клиент ушёл, из ожидания выходит. Тот же флаг пропускает такты таймеров основного
// потока (server/write-state.js).
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const BUSY_TEXT = 'Сейчас идёт загрузка таблицы: запись откроется, когда она закончится, повторите запрос';
export const COPY_BUSY_TEXT =
  'Сейчас идёт копирование сделок: запись откроется, когда оно закончится, повторите запрос';
// чем занята база (pool.kind(): 'copy' — копирование сделок, server/copy-pool.js; прочее — загрузка): текст отказа
// и отметка X-Writing для браузера ('copy' или '1', src/api.js выбирает по ней уведомление)
const busyText = pool => (pool.kind?.() === 'copy' ? COPY_BUSY_TEXT : BUSY_TEXT);
const writingMark = pool => (pool.kind?.() === 'copy' ? 'copy' : '1');

// pool — { writing(), onIdle(cb), offIdle(cb), kind?() }
// bypass(req) — запрос идёт без ожидания (опрос уже идущего расчёта, выход); divert(req, res) — true, если запрос принят
// в сторону и ответ уже отправлен (очередь заявок, server/lead-queue.js)
export function createWriteGate(pool, { waitMs = 90_000, bypass = () => false, divert = () => false } = {}) {
  return (req, res, next) => {
    // отметка для браузера: пока идёт применение загрузки, ответы это сообщают (src/api.js показывает уведомление)
    if (req.path.startsWith('/api/') && pool.writing()) res.set('X-Writing', writingMark(pool));
    if (!req.path.startsWith('/api/') || READS.has(req.method) || !pool.writing() || bypass(req)) return next();
    if (divert(req, res)) return;
    const deadline = Date.now() + waitMs;
    let timer = null;
    const done = verdict => {
      clearTimeout(timer);
      pool.offIdle(onIdle);
      res.off('close', onClose);
      verdict();
    };
    const onIdle = () => {
      if (!pool.writing()) done(next);
      // следующий расчёт уже занял базу: ждём дальше до срока
    };
    const onClose = () => {
      clearTimeout(timer);
      pool.offIdle(onIdle);
    };
    timer = setTimeout(
      () =>
        done(() => {
          if (!pool.writing()) return next();
          res.set('Retry-After', String(pool.retryAfter?.() ?? 5));
          res.set('X-Writing', writingMark(pool));
          res.status(503).json({ error: busyText(pool) });
        }),
      Math.max(0, deadline - Date.now()),
    );
    pool.onIdle(onIdle);
    res.on('close', onClose);
  };
}
