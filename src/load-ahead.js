// today CRM: подгрузка заранее («включи подгрузку заранее во всех списках»). Следующая порция
// списка просится, когда до его конца остаётся LOAD_AHEAD пикселей: пока человек листает загруженное, порция
// приходит, и конца списка он не видит. Запас считается от ближайшего прокручиваемого блока (колонка доски, область
// отчёта), а не от окна: иначе блок обрезал бы запас.
export const LOAD_AHEAD = 1600;

const scrollerOf = el => {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
};

// следить за концом списка el: onNear — когда он ближе ahead пикселей к видимой части; вернуть — перестать следить
export function watchNearEnd(el, onNear, ahead = LOAD_AHEAD) {
  const watch = new IntersectionObserver(
    entries => {
      if (entries.some(e => e.isIntersecting)) onNear();
    },
    { root: scrollerOf(el), rootMargin: `0px 0px ${ahead}px 0px` },
  );
  watch.observe(el);
  return () => watch.disconnect();
}
