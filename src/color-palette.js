// today CRM: палитра цветов этапов и тегов. Это цвета данных — они хранятся в базе у этапа
// или тега, а не в токенах оформления (src/tokens.css). Свой цвет пользователя тоже живёт в базе и попадает
// в строку «Ваши цвета» палитры (GET /api/colors/used).
export const PALETTE = [
  ['#fffeb2', '#ffdc7f', '#ffc8c8', '#f9deff', '#ccc8f9', '#c1e0ff', '#98cbff', '#87f2c0', '#deff81', '#ebffb1'],
  // средние
  ['#ffd166', '#ffab6b', '#ff8a8a', '#f29fd6', '#b39ddb', '#90b4f5', '#6fc8f0', '#6fd6b0', '#a8d672', '#d6c38a'],
  // насыщенные
  ['#e3b416', '#f08c2e', '#e05252', '#d65aa5', '#8e6ad8', '#3d7be0', '#1f9fd1', '#26a69a', '#4caf50', '#9b7b5a'],
];
// серые — «неактуальный»: тег с серым цветом показывается приглушённо (чтобы не привлекал внимание)
export const GRAYS = ['#f1f3f4', '#dadce0', '#c9ccd1', '#9aa0a6', '#5f6368'];
export const ALL_COLORS = [...PALETTE.flat(), ...GRAYS];
// с чего начинается «Свой цвет…»
export const DEFAULT_CUSTOM = '#4d6f9e';
export const validColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export const isMutedColor = color => GRAYS.includes(String(color || '').toLowerCase());

// текст на цветном фоне («в тёмной теме не видно надписей на этапах»): цвет этапа или тега — данные,
// одинаковые в обеих темах, поэтому текст на нём выбираем по самому фону, а не по теме: почти чёрный (--dark-side) или белый
// (--text-inverse), они одинаковые в обеих темах, — тот, у которого контраст с фоном выше (WCAG); на палитре не ниже 4,2:1. Не цвет палитры
// (var(--…) или пусто) — обычный текст темы.
const channel = v => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
export const luminance = hex => {
  const n = parseInt(String(hex).slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const INK_DARK = luminance('#18191a'); // --dark-side в tokens.css
export const inkOn = color => {
  if (!validColor(color)) return 'var(--text)';
  const bg = luminance(color);
  return contrast(bg, INK_DARK) >= contrast(bg, 1) ? 'var(--dark-side)' : 'var(--text-inverse)';
};
