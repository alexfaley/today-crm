// today CRM: пружинка у края прокрутки, как в Safari на iPhone (быстрое окно сделки: «точь-в-точь,
// как в нативном мобильном Safari»). Как у iOS:
// 1) тянешь за край — список идёт с сопротивлением по формуле iOS: (1 − 1 / (x·0,55 / h + 1)) · h; h — высота области,
//    но не больше REACH: колесо и тачпад дают большой ход, и на всю высоту окна список уезжал слишком далеко
// («слишком длинный ход»);
// 2) отпустил — возвращается пружиной без перелёта (критическое затухание, ω = 0,0193 1/мс, как у лент сайтов, ~0,4 с);
// 3) долистал до края по инерции — короткий отскок со скоростью жеста и обратно;
// 4) потянул вниз у верха дальше REFRESH_AT и отпустил — сверху крутится колёсико и окно обновляется, как страница
// в Safari («там колесико крутится сверху»).
// Колесо и тачпад не уходят в страницу под окном. Сдвиг — переменная --pull у области, содержимое двигает transform
// (только пока есть сдвиг: класс is-pulled, иначе окна position: fixed внутри строк встали бы не на место).
// Колёсику — --pull-p: сколько натянуто до обновления, от 0 до 1; is-armed — отпустишь, и обновится; is-refreshing — крутится.
import { useEffect, useLayoutEffect, useRef } from 'react';

export const OMEGA = 0.0193; // жёсткость пружины, 1/мс
const COEFF = 0.55; // коэффициент сопротивления iOS
export const REACH = 140; // предел натяжения, px
// у нижнего края ход минимальный: задачи чуть-чуть бьются о край
export const REACH_BOTTOM = 16;
export const BOUNCE_BOTTOM = 0.4; // скорость отскока снизу, px/мс: подъём не выше 8 px
export const REFRESH_AT = 56; // натянули вниз дальше — по отпусканию окно обновляется
export const HOLD = 40; // на этой высоте колёсико крутится, пока идёт обновление
const MIN_SPIN_MS = 250; // колёсико крутится не меньше: быстрый ответ сервера иначе мелькнёт и не будет замечен
// после обновления колёсико уходит в 2,5 раза быстрее обычного возврата («в 2-3 раза быстрее должно уходить»)
const AWAY = 2.5;
const PAUSE_MS = 120; // столько без событий колеса — новый жест
const RELEASE_MS = 80; // палец на тачпаде замер или отпущен — возвращаем

// сколько видно при натяжении raw (сколько «протянули» пальцем) у области высотой size
export const rubber = (raw, size) => Math.sign(raw) * (1 - 1 / ((Math.abs(raw) * COEFF) / size + 1)) * size;
// обратное: какое натяжение даёт видимый сдвиг shown — чтобы подхватить список посреди возврата
export const unrubber = (shown, size) => {
  const x = Math.min(Math.abs(shown), size * 0.999);
  return Math.sign(shown) * (x / (COEFF * (1 - x / size)));
};
// положение пружины через t мс: старт x0, скорость v0 (px/мс), критическое затухание
export const springAt = (x0, v0, t, w = OMEGA) => (x0 + (v0 + w * x0) * t) * Math.exp(-w * t);

// Разбор колеса тачпада: где палец, где инерция после отпускания, где новый свайп.
// Инерция — дельты в ту же сторону, каждая не больше прошлой; новый свайп — смена стороны, пауза или дельты снова растут.
// Раньше новый свайп посреди хвоста инерции принимался за её продолжение и съедался: пружина срабатывала через раз
// («если несколько раз подряд сделать свайп… она запускается не каждый раз»).
export function wheelTracker() {
  let last = 0,
    lastAt = -Infinity,
    fading = 0,
    rising = 0;
  return (delta, now) => {
    const gap = now - lastAt;
    let fresh = false;
    if (gap > PAUSE_MS || Math.sign(delta) !== Math.sign(last)) {
      fading = 0;
      rising = 0;
      fresh = true;
    } else if (Math.abs(delta) <= Math.abs(last)) {
      fading++;
      rising = 0;
    } else {
      fading = 0;
      rising++;
      if (rising >= 2) fresh = true; // разгоняется два события подряд — палец снова ведёт
    }
    last = delta;
    lastAt = now;
    return { gap, fading, fresh };
  };
}

export function useSpringScroll(ref, enabled = true, onRefresh) {
  const refreshRef = useRef(onRefresh);
  useLayoutEffect(() => {
    refreshRef.current = onRefresh;
  });
  const canRefresh = !!onRefresh;
  useEffect(() => {
    const box = ref.current;
    if (!box || !enabled) return undefined;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined;
    let mode = 'idle', // idle — ничего не тянем; drag — тянут; spring — возвращается сама; hold — держим колёсико
      raw = 0,
      shown = 0,
      frame = 0,
      timer = 0,
      spinTimer = 0,
      alive = true,
      refreshing = false,
      coasting = false; // остаток инерции этого жеста гасим, пока не начнётся новый свайп
    const track = wheelTracker();
    // предел по стороне: вниз у верха (side > 0) — до REACH, вверх у низа — до REACH_BOTTOM
    const size = side => Math.min(Math.max(box.clientHeight, 1), side < 0 ? REACH_BOTTOM : REACH);
    const show = px => {
      shown = Math.abs(px) < 0.5 ? 0 : px;
      if (!shown) {
        box.classList.remove('is-pulled', 'is-armed');
        box.style.removeProperty('--pull');
        box.style.removeProperty('--pull-p');
        return;
      }
      box.classList.add('is-pulled');
      box.style.setProperty('--pull', `${shown.toFixed(2)}px`);
      if (!canRefresh) return;
      box.style.setProperty('--pull-p', (shown > 0 ? Math.min(shown / REFRESH_AT, 1) : 0).toFixed(3));
      box.classList.toggle('is-armed', mode === 'drag' && shown >= REFRESH_AT);
    };
    // пружина от x0 со скоростью v0 к target: 0 — на место, HOLD — к колёсику; w — жёсткость
    const springFrom = (x0, v0, target = 0, w = OMEGA) => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      mode = 'spring';
      raw = 0;
      const start = performance.now();
      const step = now => {
        const t = now - start,
          x = target + springAt(x0 - target, v0, t, w);
        if (t > 40 && Math.abs(x - target) < 0.5) {
          mode = target ? 'hold' : 'idle';
          show(target);
          return;
        }
        show(x);
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const refresh = () => {
      refreshing = true;
      box.classList.add('is-refreshing');
      springFrom(shown, 0, HOLD);
      const started = performance.now();
      Promise.resolve()
        .then(() => refreshRef.current?.())
        .catch(() => {})
        .finally(() => {
          spinTimer = setTimeout(
            () => {
              if (!alive) return;
              refreshing = false;
              box.classList.remove('is-refreshing');
              if (mode !== 'drag') springFrom(shown, 0, 0, OMEGA * AWAY);
            },
            Math.max(0, MIN_SPIN_MS - (performance.now() - started)),
          );
        });
    };
    const release = () => {
      if (mode !== 'drag') return;
      if (refreshing) springFrom(shown, 0, shown > 0 ? HOLD : 0);
      else if (canRefresh && shown >= REFRESH_AT) refresh();
      else springFrom(shown, 0);
    };
    const onWheel = event => {
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return; // масштаб и жест вбок не трогаем
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
      if (!delta) return;
      const { gap, fading, fresh } = track(delta, event.timeStamp || performance.now());
      if (fresh) coasting = false;
      const atTop = box.scrollTop <= 0,
        atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
      const outward = (delta < 0 && atTop) || (delta > 0 && atBottom);
      if (coasting) {
        if (outward || mode !== 'idle') event.preventDefault();
        return;
      }
      if (mode === 'drag') {
        event.preventDefault();
        // палец отпущен, дальше идёт инерция — возвращаем сразу, как iOS
        if (fading >= 4) {
          coasting = true;
          release();
          return;
        }
        raw -= delta;
        // потянули назад за край — обычная прокрутка снова наша
        if ((shown > 0 && raw <= 0) || (shown < 0 && raw >= 0)) {
          clearTimeout(timer);
          mode = refreshing ? 'hold' : 'idle';
          show(0);
          return;
        }
        show(rubber(raw, size(raw)));
        clearTimeout(timer);
        timer = setTimeout(release, RELEASE_MS);
        return;
      }
      if (!outward) return; // список листается сам
      event.preventDefault();
      // долистали до края по инерции — короткий отскок со скоростью жеста
      if (mode === 'idle' && fading >= 2) {
        coasting = true;
        const speed = Math.max(-2.4, Math.min(2.4, -delta / Math.max(gap, 8)));
        springFrom(0, speed < 0 ? Math.max(speed * 0.6, -BOUNCE_BOTTOM) : speed * 0.6);
        return;
      }
      // новый жест за край (в том числе посреди возврата — подхватываем с того места)
      cancelAnimationFrame(frame);
      mode = 'drag';
      const side = shown || -delta;
      raw = unrubber(shown, size(side)) - delta;
      show(rubber(raw, size(raw)));
      clearTimeout(timer);
      timer = setTimeout(release, RELEASE_MS);
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clearTimeout(spinTimer);
      box.removeEventListener('wheel', onWheel);
      box.style.removeProperty('--pull');
      box.style.removeProperty('--pull-p');
      box.classList.remove('is-pulled', 'is-armed', 'is-refreshing');
    };
  }, [ref, enabled, canRefresh]);
}
