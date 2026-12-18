// today CRM: миниатюра фото в ленте наклоняется за курсором и чуть увеличивается — «для тактильности»
//. Только мышь или тачпад ((hover: hover) and (pointer: fine)) и без prefers-reduced-motion.
// Пишет переменные --tilt-x / --tilt-y (от -1 до 1) прямо в стиль кнопки, без перерисовки React; вид — attachments.css.
const query = '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)';
const canTilt = () => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches;

const frames = new WeakMap();

function set(el, x, y) {
  cancelAnimationFrame(frames.get(el));
  frames.set(
    el,
    requestAnimationFrame(() => {
      el.style.setProperty('--tilt-x', x.toFixed(3));
      el.style.setProperty('--tilt-y', y.toFixed(3));
    }),
  );
}

export function tiltMove(e) {
  if (e.pointerType !== 'mouse' || !canTilt()) return;
  const el = e.currentTarget;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const x = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
  const y = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
  el.classList.add('is-tilting');
  set(el, x, y);
}

export function tiltLeave(e) {
  const el = e.currentTarget;
  el.classList.remove('is-tilting');
  set(el, 0, 0);
}
