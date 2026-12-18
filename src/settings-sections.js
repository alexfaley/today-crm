import { t } from './i18n.js';
import { can, canAny, canConfigureTelegram, isGuestAuth, isOwnerAuth } from './access.js';
// today CRM: разделы «Настроек» — одни и те же слева на экране настроек и в подменю по наведению.
// Разделы по правам: «Уведомления», «Обслуживание», «Обновления» — settings.maintenance; «Причины отказа» —
// settings.pipelines; «Интеграции» — settings.integrations; «Переезд из другой CRM» — только владелец (isOwnerAuth, как на
// сервере mayMigrate); «Роли» — settings.roles. Остальные — всем сотрудникам, правка внутри — по праву маршрута.
// «Поддержать проект» — всем, включая гостя, отдельной строкой вне папок. Раздел
// обязателен по лицензии (AGPLv3, условие 7(b), см. NOTICE): убирать его из меню и прятать от кого-либо нельзя.
// Гостю — личный блок: пароль, язык, тема в «Общих настройках», и «Поддержать проект».
// Папки: пять папок по смыслу.
// «Значки» из меню убраны, каталог открывается по адресу /settings#icons — HIDDEN_SECTIONS.

export const SETTINGS_FOLDERS = [
  ['account', 'Аккаунт'],
  ['team', 'Команда'],
  ['deals', 'Сделки'],
  ['data', 'Данные'],
  ['system', 'Система'],
];

// раздел → [ключ, подпись, папка]; папка null — строка вне папок
export function settingsSections(auth) {
  const donate = ['donate', t('Поддержать проект'), null];
  if (isGuestAuth(auth)) return [['general', t('Общие настройки'), null], donate];
  const maintenance = can(auth, 'settings.maintenance'),
    pipelines = can(auth, 'settings.pipelines');
  return [
    ['general', t('Общие настройки'), 'account'],
    ...(canAny(auth, 'api.mcp', 'api.personal') ? [['keys', t('Ключи API и MCP'), 'account']] : []),
    ['users', t('Пользователи'), 'team'],
    ...(can(auth, 'settings.roles') ? [['roles', t('Роли'), 'team']] : []),
    ['pipelines', t('Воронки и этапы'), 'deals'],
    ['fields', t('Поля'), 'deals'],
    ...(pipelines ? [['loss-reasons', t('Причины отказа'), 'deals']] : []),
    ...(can(auth, 'settings.integrations') ? [['message-templates', t('Шаблоны сообщений'), 'data']] : []),
    ...(can(auth, 'settings.integrations') ? [['auto-replies', t('Автоответы'), 'data']] : []),
    ...(canConfigureTelegram(auth) ? [['telegram', t('Telegram'), 'data']] : []),
    ...(can(auth, 'settings.integrations') ? [['integrations', t('Интеграции'), 'data']] : []),
    ...(isOwnerAuth(auth) ? [['migration', t('Переезд из другой CRM'), 'data']] : []),
    ['trash', t('Корзина'), 'data'],
    ...(maintenance ? [['notifications', t('Уведомления'), 'system']] : []),
    ...(maintenance ? [['maintenance', t('Обслуживание'), 'system']] : []),
    ...(maintenance ? [['updates', t('Обновления'), 'system']] : []),
    donate,
  ];
}

// разделы вне меню: открываются только по адресу, если есть право
export const HIDDEN_SECTIONS = auth => (can(auth, 'settings.pipelines') ? ['icons'] : []);

// меню по папкам: [{ folder, label, items }] — у строки вне папок folder null; пустые папки не показываются
export function settingsMenu(sections) {
  const out = [];
  for (const [folder, label] of SETTINGS_FOLDERS) {
    const items = sections.filter(s => s[2] === folder);
    if (items.length) out.push({ folder, label: t(label), items });
  }
  for (const item of sections.filter(s => !s[2])) out.push({ folder: null, label: item[1], items: [item] });
  return out;
}
