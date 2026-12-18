// today CRM: возврат из сделки на то же место доски или списка . При открытии сделки с доски запоминаем прокрутку доски по горизонтали, каждой колонки и списка;
// при возврате (кнопкой в сделке или «Назад» браузера) ставим её обратно. Карточки в колонках и строки списка
// подгружаются страницами — если нужного места ещё нет, ждём, пока догрузится (не дольше нескольких секунд).
// Пользователь начал крутить сам — восстановление прекращается. Карточка, из которой вернулись, мигает мягким фоном.

const columnKey = (column, index) => column.dataset.stageId || `i${index}`;

export function snapshotDealsScroll(dealId = null) {
  const snap = { board: null, columns: {}, list: null, dealId };
  const board = document.querySelector('.board');
  if (board) {
    snap.board = board.scrollLeft;
    [...board.querySelectorAll(':scope > .column')].forEach((column, index) => {
      const body = column.querySelector('.column-body');
      if (body?.scrollTop) snap.columns[columnKey(column, index)] = body.scrollTop;
    });
  }
  const list = document.querySelector('.deal-list-page');
  if (list) snap.list = list.scrollTop;
  return snap;
}

// карточка (или строка списка), из которой открывали сделку, коротко мигает мягким фоном ; сделку перевели на другой этап и её на месте нет — мигать нечему. Та же подсветка — у карточки,
// которую быстрое окно перевело на другой этап
// stageId — ждать карточку уже в колонке нового этапа: старая, из прежней колонки, вот-вот исчезнет вместе с подсветкой
export function flashDeal(dealId, { stageId, tries = 12 } = {}) {
  if (!dealId) return;
  const card = stageId
    ? `.board .column[data-stage-id="${stageId}"] [data-board-item="${dealId}"]`
    : `.board [data-board-item="${dealId}"]`;
  const el = document.querySelector(`${card}, .deal-list-page [data-deal-row="${dealId}"]`);
  // доска могла ещё не отрисоваться после возврата — подождать немного
  if (!el) {
    if (tries > 0) setTimeout(() => flashDeal(dealId, { stageId, tries: tries - 1 }), 120);
    return;
  }
  const box = el.getBoundingClientRect();
  if (box.bottom < 0 || box.top > window.innerHeight) return;
  el.classList.remove('is-returned');
  void el.offsetWidth; // перезапуск анимации, если мигает второй раз подряд
  el.classList.add('is-returned');
  el.addEventListener('animationend', () => el.classList.remove('is-returned'), { once: true });
}

export function restoreDealsScroll(snap, { timeout = 5000 } = {}) {
  if (!snap) return () => {};
  const started = Date.now();
  let stopped = false,
    timer = 0;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'])
      window.removeEventListener(type, stop, { capture: true });
  };
  for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'])
    window.addEventListener(type, stop, { capture: true, passive: true });
  // true — место достигнуто; false — элемента ещё нет или прокрутка упёрлась в конец догруженного
  const put = (el, prop, value) => {
    if (!el) return false;
    el[prop] = value;
    return Math.abs(el[prop] - value) <= 2;
  };
  const step = () => {
    if (stopped) return;
    let done = true;
    const board = document.querySelector('.board');
    if (snap.board) done = put(board, 'scrollLeft', snap.board) && done;
    if (board) {
      const columns = [...board.querySelectorAll(':scope > .column')];
      for (const [key, top] of Object.entries(snap.columns)) {
        const column = columns.find((c, i) => columnKey(c, i) === key);
        done = put(column?.querySelector('.column-body'), 'scrollTop', top) && done;
      }
    } else if (snap.board || Object.keys(snap.columns).length) done = false;
    if (snap.list) done = put(document.querySelector('.deal-list-page'), 'scrollTop', snap.list) && done;
    if (done || Date.now() - started > timeout) {
      stop();
      flashDeal(snap.dealId);
    } else timer = setTimeout(step, 120);
  };
  requestAnimationFrame(step);
  return stop;
}
