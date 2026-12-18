// today CRM: учёт времени в CRM для «Отчёты → Журнал действий». Раз в минуту вкладка отмечается
// на сервере (/api/me/presence), если она на экране и человек за последние 5 минут двигал мышью, листал, печатал
// или касался экрана. Открытая и забытая вкладка время не набирает. Отметка — одна на минуту, повтор сервер не считает.
import { quiet } from './quiet.js';
import { appPath } from './app-base.js';

const BEAT = 60000,
  IDLE = 5 * 60000;

export function startPresence(onNotice) {
  let last = Date.now(),
    sequence = 0,
    expires;
  const touch = () => {
    const idle = Date.now() - last > IDLE;
    last = Date.now();
    if (idle) beat();
  };
  const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'];
  for (const e of events) window.addEventListener(e, touch, { passive: true, capture: true });
  const beat = () => {
    if (document.visibilityState !== 'visible' || Date.now() - last > IDLE) return;
    const current = ++sequence;
    fetch(appPath('/api/me/presence'), { method: 'POST', credentials: 'same-origin', keepalive: true })
      .then(response => {
        if (current !== sequence || response.status !== 204) return;
        const encoded = response.headers.get('X-CRM-Notice');
        const notice = encoded
          ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0))))
          : null;
        clearTimeout(expires);
        onNotice(notice);
        // Плашка исчезнет в срок, даже если на время работ сервер недоступен.
        if (notice && notice.remaining_ms <= 2147483647)
          expires = setTimeout(() => onNotice(null), notice.remaining_ms);
      })
      .catch(quiet('отметка «в сети»'));
  };
  // вернулся на вкладку — отметить сразу, не дожидаясь следующей минуты
  const back = () => {
    if (document.visibilityState === 'visible') {
      last = Date.now();
      beat();
    }
  };
  document.addEventListener('visibilitychange', back);
  beat();
  const timer = setInterval(beat, BEAT);
  return () => {
    sequence++;
    clearTimeout(expires);
    clearInterval(timer);
    document.removeEventListener('visibilitychange', back);
    for (const e of events) window.removeEventListener(e, touch, { capture: true });
  };
}
