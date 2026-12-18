// today CRM: перенос карточек на доске мышкой — тактильно и с местом между карточками.
// Карточка «поднимается» (копия под курсором с тенью и наклоном), соседи плавно раздвигаются (FLIP),
// на месте вставки — заглушка; после отпускания копия мягко садится в заглушку. Esc отменяет перенос.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import './deal-card.css';

// Порядок в столбце: board_position, у старых сделок без него — по номеру, новые сверху
export const boardKey = deal => deal.board_position ?? -deal.id;
export const sortForBoard = (a, b) => boardKey(a) - boardKey(b);

// Место между соседями (список без переносимой сделки, index — куда вставить)
export function positionBetween(list, index) {
  const prev = list[index - 1],
    next = list[index];
  if (prev && next) return (boardKey(prev) + boardKey(next)) / 2;
  if (prev) return boardKey(prev) + 1;
  if (next) return boardKey(next) - 1;
  return 0;
}

const THRESHOLD = 5,
  EDGE = 70,
  SPEED = 14,
  EASE = 'cubic-bezier(.2,.8,.2,1)';
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function useBoardDrag({ onDrop }) {
  const [drag, setDrag] = useState(null); // {id, fromStage, overStage, overIndex, height}
  const state = useRef(null),
    ghost = useRef(null),
    before = useRef(null),
    frame = useRef(0),
    justDragged = useRef(false),
    dropRef = useRef(onDrop),
    listeners = useRef(null);
  dropRef.current = onDrop;

  // замеряем только задействованные столбцы: на доске сотни карточек, полный замер в Safari даёт заминку
  const columnItems = stages =>
    [...new Set(stages.filter(v => v != null))].flatMap(id => [
      ...document.querySelectorAll(`[data-stage-id="${id}"] [data-board-item]`),
    ]);
  const measure = stages => {
    const map = new Map();
    for (const el of columnItems(stages)) map.set(el.dataset.boardItem, el.getBoundingClientRect());
    return { map, stages };
  };

  // FLIP: соседи переезжают на новое место плавно, без рывка
  useLayoutEffect(() => {
    const prev = before.current;
    before.current = null;
    if (!prev || reduced()) return;
    const vh = window.innerHeight;
    for (const el of columnItems(prev.stages)) {
      const was = prev.map.get(el.dataset.boardItem);
      if (!was) continue;
      const now = el.getBoundingClientRect(),
        dx = was.left - now.left,
        dy = was.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      // за пределами экрана не анимируем: в столбце бывают сотни карточек, анимация каждой даёт рывок
      if ((now.bottom < 0 || now.top > vh) && (was.bottom < 0 || was.top > vh)) continue;
      el.animate([{ transform: `translate3d(${dx}px,${dy}px,0)` }, { transform: 'none' }], {
        duration: 220,
        easing: EASE,
      });
    }
  }, [drag?.overStage, drag?.overIndex]);

  // столбец под точкой — по раскладке: пока тянем, приложение не ловит указатель (курсор «схвачено» берётся с body)
  const inside = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const columnAt = (x, y) => {
    const board = document.querySelector('.board');
    if (!board || !inside(board.getBoundingClientRect(), x, y)) return null;
    return (
      [...board.querySelectorAll('[data-stage-id]')].find(column => inside(column.getBoundingClientRect(), x, y)) ||
      null
    );
  };
  const target = (x, y) => {
    const column = columnAt(x, y);
    if (!column) return null;
    const stage = Number(column.dataset.stageId);
    const cards = [...column.querySelectorAll('[data-board-item]')].filter(c => c.dataset.boardItem !== 'ph');
    let index = 0;
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      if (y > r.top + r.height / 2) index++;
    }
    return { stage, index };
  };

  // один кадр: сначала читаем раскладку (место вставки), потом пишем положение копии — без лишних пересчётов
  const tick = () => {
    const s = state.current;
    if (!s) return;
    const board = document.querySelector('.board');
    let scrolled = false;
    if (board) {
      const r = board.getBoundingClientRect();
      if (s.x < r.left + EDGE) {
        board.scrollLeft -= SPEED;
        scrolled = true;
      } else if (s.x > r.right - EDGE) {
        board.scrollLeft += SPEED;
        scrolled = true;
      }
    }
    const body = columnAt(s.x, s.y)?.querySelector('.column-body');
    if (body) {
      const r = body.getBoundingClientRect();
      if (s.y < r.top + EDGE / 2) {
        body.scrollTop -= SPEED * 0.7;
        scrolled = true;
      } else if (s.y > r.bottom - EDGE) {
        body.scrollTop += SPEED * 0.7;
        scrolled = true;
      }
    }
    if (scrolled || s.x !== s.lastX || s.y !== s.lastY) {
      const t = target(s.x, s.y);
      if (t && (t.stage !== s.overStage || t.index !== s.overIndex)) {
        before.current = measure([s.fromStage, s.overStage, t.stage]);
        s.overStage = t.stage;
        s.overIndex = t.index;
        setDrag(d => d && { ...d, overStage: t.stage, overIndex: t.index });
      }
    }
    if (ghost.current && (s.x !== s.lastX || s.y !== s.lastY))
      ghost.current.style.transform = `translate3d(${s.x - s.dx}px,${s.y - s.dy}px,0)`;
    s.lastX = s.x;
    s.lastY = s.y;
    frame.current = requestAnimationFrame(tick);
  };

  // снимаем ровно те обработчики, что повесили при нажатии (функции пересоздаются на каждой отрисовке:
  // раньше снимались чужие копии, и после переноса «рука» на всей странице могла остаться)
  const cleanup = () => {
    cancelAnimationFrame(frame.current);
    const l = listeners.current;
    listeners.current = null;
    if (l) {
      window.removeEventListener('pointermove', l.move);
      window.removeEventListener('pointerup', l.up);
      window.removeEventListener('pointercancel', l.cancel);
      window.removeEventListener('keydown', l.key);
      window.removeEventListener('blur', l.cancel);
      document.removeEventListener('visibilitychange', l.hidden);
    }
    document.body.classList.remove('board-dragging');
  };

  // копия под курсором: внешний слой только едет за мышью (без перехода), внутренний один раз «поднимается»
  const begin = s => {
    const card = s.card,
      r = card.getBoundingClientRect();
    const wrap = document.createElement('div');
    wrap.className = 'deal-card-ghost-wrap';
    Object.assign(wrap.style, { width: `${r.width}px`, transform: `translate3d(${r.left}px,${r.top}px,0)` });
    const g = card.cloneNode(true);
    g.classList.add('deal-card-ghost');
    g.removeAttribute('data-board-item');
    g.style.margin = '0';
    wrap.appendChild(g);
    document.body.appendChild(wrap);
    ghost.current = wrap;
    s.lastX = s.lastY = null;
    requestAnimationFrame(() => g.classList.add('is-lifted'));
    s.active = true;
    s.overStage = s.fromStage;
    s.overIndex = s.index;
    document.body.classList.add('board-dragging');
    before.current = measure([s.fromStage]);
    setDrag({ id: s.id, fromStage: s.fromStage, overStage: s.fromStage, overIndex: s.index, height: r.height });
    frame.current = requestAnimationFrame(tick);
  };

  // движение мыши только запоминаем — рисуем в кадре анимации
  function onMove(e) {
    const s = state.current;
    if (!s) return;
    // кнопку отпустили за окном браузера (Safari об этом не сообщает): перенос отменяем, карточку никуда не бросаем
    if (e.buttons === 0) {
      finish(false);
      return;
    }
    s.x = e.clientX;
    s.y = e.clientY;
    if (!s.active && Math.hypot(s.x - s.sx, s.y - s.sy) >= THRESHOLD) begin(s);
  }
  function finish(commit) {
    const s = state.current;
    state.current = null;
    cleanup();
    if (!s?.active) {
      return;
    }
    justDragged.current = true;
    setTimeout(() => {
      justDragged.current = false;
    }, 0);
    const wrap = ghost.current;
    ghost.current = null;
    const ph = document.querySelector('[data-board-item="ph"]');
    // посадка: по концу анимации или через 400 мс, если анимации не идут (вкладка свёрнута) — копия не зависнет
    let landed = false;
    const land = () => {
      if (landed) return;
      landed = true;
      wrap?.remove();
      setDrag(null);
    };
    setTimeout(land, 400);
    if (commit && s.overStage != null) dropRef.current(s.id, s.overStage, s.overIndex);
    if (wrap && ph && !reduced()) {
      const r = ph.getBoundingClientRect();
      wrap.firstChild?.classList.remove('is-lifted');
      wrap
        .animate([{ transform: wrap.style.transform }, { transform: `translate3d(${r.left}px,${r.top}px,0)` }], {
          duration: 200,
          easing: EASE,
          fill: 'forwards',
        })
        .finished.then(land, land);
    } else land();
  }
  // место вставки — по точке отпускания: кадр анимации мог не успеть после последнего движения (резкий бросок, медленная машина)
  function onUp(e) {
    const s = state.current,
      t = s?.active && target(e.clientX, e.clientY);
    if (t) {
      s.overStage = t.stage;
      s.overIndex = t.index;
    }
    finish(true);
  }
  function onCancel() {
    finish(false);
  }
  function onKey(e) {
    if (e.key === 'Escape') finish(false);
  }
  function onHidden() {
    if (document.visibilityState === 'hidden') finish(false);
  }
  // слушатели окна вешаются из onPointerDown (одна функция на всю жизнь доски) — свежие обработчики берём отсюда
  const handlers = useRef(null);
  handlers.current = { finish, onMove, onUp, onCancel, onKey, onHidden };

  // страховка: новое нажатие, пока прошлый перенос не закончился (браузер не прислал отпускание), — прошлый отменяем
  useEffect(() => {
    const guard = () => {
      if (state.current) handlers.current.finish(false);
    };
    window.addEventListener('pointerdown', guard, true);
    return () => window.removeEventListener('pointerdown', guard, true);
  }, []);
  const onPointerDown = useCallback((e, deal, stageIndex) => {
    if (e.button !== 0 || e.pointerType !== 'mouse') return;
    if (e.target.closest('a,button:not(.deal-card),input,select,textarea')) return;
    const card = e.currentTarget,
      r = card.getBoundingClientRect();
    state.current = {
      id: deal.id,
      fromStage: deal.stage_id,
      index: stageIndex,
      card,
      sx: e.clientX,
      sy: e.clientY,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      x: e.clientX,
      y: e.clientY,
      active: false,
    };
    if (listeners.current) cleanup();
    const h = handlers.current;
    const l = { move: h.onMove, up: h.onUp, cancel: h.onCancel, key: h.onKey, hidden: h.onHidden };
    listeners.current = l;
    window.addEventListener('pointermove', l.move);
    window.addEventListener('pointerup', l.up);
    window.addEventListener('pointercancel', l.cancel);
    window.addEventListener('keydown', l.key);
    // ушли в другое окно или вкладку посреди переноса — отмена, иначе следующий щелчок бросил бы карточку куда попало
    window.addEventListener('blur', l.cancel);
    document.addEventListener('visibilitychange', l.hidden);
  }, []);
  const wasDragged = useCallback(() => justDragged.current, []);

  // уход со страницы посреди переноса: состояние сбрасываем, оставшиеся слушатели сами снимутся на ближайшем pointerup
  useEffect(
    () => () => {
      state.current = null;
      cleanup();
      ghost.current?.remove();
    },
    [],
  );
  return { drag, onPointerDown, wasDragged };
}
