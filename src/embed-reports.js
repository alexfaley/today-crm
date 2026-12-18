// today CRM: вход окна отчётов для промо-сайта (/embed/reports, демо). Как src/boot.js: сначала словарь, потом экран
// язык — из адреса окна (?lang=ru|en|sr, без параметра — русский), не из браузера: окно повторяет страницу сайта
import { loadLang, pinLang } from './i18n.js';

pinLang(new URLSearchParams(window.location.search).get('lang') || 'ru');
loadLang().then(() => import('./EmbedReports.jsx'));
