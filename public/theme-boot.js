/* global document, localStorage, sessionStorage, window, location, history, URLSearchParams */
// today CRM: тема ставится до первой отрисовки, чтобы тёмная тема не мигала светлым при загрузке.
// Выбор хранится в браузере; переключают кнопка внизу бокового меню и «Настройки → Общие» (src/theme.js).
// «Авто» (по умолчанию) — как в системе
try {
  const theme = localStorage.getItem('today-crm-theme');
  const systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (theme === 'graphite' || (theme !== 'light' && systemDark)) document.documentElement.dataset.theme = 'graphite';
} catch {
  // хранилище закрыто — светлая тема
}
// скин: до первого кадра — только на компьютере и без ?skin=off; значения уже проверены
// приложением (src/skins/skin.js) и ставятся через setProperty
try {
  const boot = JSON.parse(localStorage.getItem('today-crm-skin-boot') || 'null');
  const phone =
    window.matchMedia && window.matchMedia('(max-width: 760px) and (hover: none) and (pointer: coarse)').matches;
  if (boot && boot.tokens && !phone && new URLSearchParams(location.search).get('skin') !== 'off') {
    const root = document.documentElement;
    if (boot.base === 'dark') root.dataset.theme = 'graphite';
    else delete root.dataset.theme;
    for (const [token, value] of Object.entries(boot.tokens))
      if (/^--[a-z0-9-]+$/.test(token)) root.style.setProperty(token, String(value));
  }
} catch {
  // нет копии скина — обычный вид
}
// язык интерфейса: до первого кадра — в <html lang>, src/i18n.js читает его отсюда и из хранилища.
// ?lang=en|sr|ru в адресе (промо-сайт ведёт в демо на языке сайта) — как выбор в настройках: пишется
// в хранилище, параметр убирается из адреса; вход сотрудника язык ссылки в этой вкладке не меняет
try {
  const known = lang => lang === 'ru' || lang === 'en' || lang === 'sr';
  const params = new URLSearchParams(location.search);
  const asked = params.get('lang');
  if (known(asked)) {
    document.documentElement.lang = asked;
    params.delete('lang');
    const rest = params.toString();
    history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    // вкладка помнит язык ссылки: вход не меняет его на язык сотрудника с сервера (src/use-signed-in.js)
    try {
      sessionStorage.setItem('today-crm-lang-url', asked);
    } catch {
      // память вкладки закрыта — язык сотрудника после входа
    }
    localStorage.setItem('today-crm-lang', asked);
  } else {
    const lang = localStorage.getItem('today-crm-lang');
    if (known(lang)) document.documentElement.lang = lang;
  }
} catch {
  // хранилище закрыто — язык из адреса только на эту страницу, иначе русский
}
