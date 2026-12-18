/* global document, window, location, URLSearchParams */
// today CRM: окно отчётов на промо-сайте (/embed/reports, только демо). Тема — из адреса окна до первой отрисовки,
// чтобы окно в «Графите» не мигало светлым: ?theme=light | graphite, без параметра — как в системе. Свой выбор темы
// сотрудника (localStorage) окно не читает: оно повторяет переключатель сайта
try {
  const theme = new URLSearchParams(location.search).get('theme');
  const systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (theme === 'graphite' || theme === 'dark' || (theme !== 'light' && systemDark))
    document.documentElement.dataset.theme = 'graphite';
  // язык окна — как у страницы сайта: ?lang=ru | en | sr (src/embed-reports.js), здесь только атрибут для переносов
  const lang = new URLSearchParams(location.search).get('lang');
  document.documentElement.lang = lang === 'en' || lang === 'sr' ? lang : 'ru';
} catch {
  // адрес не разобран — светлая тема
}
