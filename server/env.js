// today CRM: настройки из окружения. Имена — TODAY_CRM_*; прежние OPENCRM_* тоже читаются, чтобы установки,
// сделанные до переименования, продолжали работать.
export const setting = name => process.env[`TODAY_CRM_${name}`] ?? process.env[`OPENCRM_${name}`];
export const settingOn = name => setting(name) === '1';
// образ публичного демо: признак сборки VITE_PUBLIC_DEMO=1 (Dockerfile, scripts/public-demo.mjs) — без приставки
// TODAY_CRM_, поэтому не через setting; читается при каждом вызове
export const publicDemo = () => process.env.VITE_PUBLIC_DEMO === '1';
