// today CRM: оба словаря сразу — для сервера (отчёты на языке сотрудника, server/reports.js) и проверок.
// Браузер грузит только словарь своего языка (src/i18n.js).
import en from './i18n/en.js';
import sr from './i18n/sr.js';
import { addDict } from './i18n.js';

addDict('en', en);
addDict('sr', sr);
