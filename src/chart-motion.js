// today CRM: плашка с цифрой по щелчку на любой график и анимация построения при прокрутке.
// Наведение только подсвечивает полоску на полтона (src/chart-motion.css), плашка — по щелчку.
//
// Разметка графиков, а не код каждого графика:
//   data-chart                 — контейнер графика: когда он впервые виден на экране, получает класс is-revealed
//                                и столбики вырастают, кольцо прорисовывается, линия рисуется (src/chart-motion.css);
//   data-chart-value="12"      — цель щелчка (строка, столбик, точка): плашка с цифрой, data-chart-label — подпись;
//   data-chart-bar / ="y"      — сама полоска: растёт слева направо или снизу вверх, плашка встаёт у её конца;
//   data-chart-drill="ключ"   — плашка становится ссылкой на список сделок за цифрой (src/Reports.jsx, DrillPanel);
//   data-chart-anchor          — точка, над которой встаёт плашка, если полоски нет (точки линейного графика);
//   data-chart-line, -dot      — линия и точки линейного графика: линия рисуется, точки проявляются;
//   data-chart-segments='[…]'  — кольцо на conic-gradient: [{ from, to, value, label }] в процентах круга,
//                                data-chart-start — угол начала в градусах (как «from 35deg»).
// Тексты в плашку — только через textContent: названия этапов и источников — данные пользователей.

import { parseJsonList } from './json.js';
import { t } from './i18n.js';
import './chart-motion.css';

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

let tip = null;
function tooltip() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  const value = document.createElement('b'),
    label = document.createElement('span'),
    link = document.createElement('i');
  link.textContent = t('Показать сделки →');
  link.hidden = true;
  tip.append(value, label, link);
  document.body.append(tip);
  return tip;
}

// плашка у цели с data-chart-drill — ссылка: щелчок по ней открывает тот же список сделок, что цифра рядом
// (событие chart-drill на window, его слушает src/Reports.jsx)
function show(anchor, value, label, drill = '') {
  const box = tooltip();
  box.querySelector('b').textContent = value;
  box.querySelector('span').textContent = label || '';
  box.querySelector('span').hidden = !label;
  box.querySelector('i').hidden = !drill;
  box.classList.toggle('is-link', !!drill);
  box.dataset.drill = drill;
  box.setAttribute('role', drill ? 'button' : 'tooltip');
  box.hidden = false;
  // плашка над концом полоски (или над точкой), не уходит за края окна
  const r = anchor.getBoundingClientRect(),
    w = box.offsetWidth,
    h = box.offsetHeight;
  const x = Math.min(Math.max(8, r.right - w / 2), window.innerWidth - w - 8);
  const above = r.top - h - 8;
  box.style.left = `${x}px`;
  box.style.top = `${above < 8 ? r.bottom + 8 : above}px`;
}
const hide = () => {
  if (tip) tip.hidden = true;
};

// точка, к которой привязана плашка: конец полоски внутри цели, иначе сама цель
const anchorOf = target => target.querySelector('[data-chart-bar], [data-chart-anchor]') || target;

// доля кольца под курсором: угол от центра → сегмент
function segmentAt(el, event) {
  const segments = parseJsonList(el.dataset.chartSegments);
  const r = el.getBoundingClientRect(),
    dx = event.clientX - (r.left + r.width / 2),
    dy = event.clientY - (r.top + r.height / 2),
    radius = Math.hypot(dx, dy);
  // дырка в середине кольца — не доля
  if (radius > r.width / 2 || radius < r.width * 0.28) return null;
  const angle = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360 - Number(el.dataset.chartStart || 0)) % 360;
  const pct = (angle / 360) * 100;
  return segments.find(s => pct >= s.from && pct < s.to) || null;
}

// щелчок по графику: плашка у цели; повторный щелчок по той же цели или щелчок мимо — убрать.
// Щелчок по кнопке внутри строки графика (цифра со списком сделок) плашку не трогает
let shownFor = null;
function onClick(event) {
  const own = event.target.closest?.('.chart-tip');
  if (own) {
    const key = own.dataset.drill;
    hideTip();
    if (key) window.dispatchEvent(new CustomEvent('chart-drill', { detail: key }));
    return;
  }
  if (event.target.closest?.('button, a, input, select, textarea')) return;
  const donut = event.target.closest?.('[data-chart-segments]');
  if (donut) {
    const seg = segmentAt(donut, event);
    if (!seg || shownFor === seg) return hideTip();
    const box = tooltip();
    show(donut, seg.value, seg.label);
    box.style.left = `${Math.min(event.clientX + 12, window.innerWidth - box.offsetWidth - 8)}px`;
    box.style.top = `${Math.max(8, event.clientY - box.offsetHeight - 12)}px`;
    shownFor = seg;
    return;
  }
  const target = event.target.closest?.('[data-chart-value]');
  if (!target || shownFor === target) return hideTip();
  show(anchorOf(target), target.dataset.chartValue, target.dataset.chartLabel, target.dataset.chartDrill || '');
  shownFor = target;
}
function hideTip() {
  hide();
  shownFor = null;
}

let installed = false;
export function installChartMotion() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('click', onClick);
  document.addEventListener('scroll', hideTip, { capture: true, passive: true });
  window.addEventListener('resize', hideTip);
  document.addEventListener('keydown', event => event.key === 'Escape' && hideTip());

  // анимация построения: только если система не просит меньше движения; без класса chart-motion графики видны сразу
  if (reducedMotion() || typeof IntersectionObserver === 'undefined') return;
  document.documentElement.classList.add('chart-motion');
  const seen = new IntersectionObserver(
    entries => {
      for (const entry of entries)
        if (entry.isIntersecting) {
          entry.target.classList.add('is-revealed');
          seen.unobserve(entry.target);
        }
    },
    { threshold: 0.25 },
  );
  const watch = root => {
    if (root.nodeType !== 1) return;
    if (root.matches('[data-chart]:not(.is-revealed)')) seen.observe(root);
    for (const el of root.querySelectorAll('[data-chart]:not(.is-revealed)')) seen.observe(el);
  };
  watch(document.body);
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) watch(node);
  }).observe(document.body, { childList: true, subtree: true });
}
