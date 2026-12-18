import { t } from './i18n.js';
export const dealCardFieldOptions = [
  ['client', t('Контакт и компания')],
  ['updated', t('Время обновления')],
  ['owner', t('Ответственный')],
  ['price', t('Бюджет')],
  ['source', t('Источник')],
  ['tags', t('Теги')],
  ['task', t('Ближайшая задача')],
  ['last_communication', t('Последний контакт')],
];

export const defaultDealCardFields = ['client', 'updated', 'tags', 'task'];

export const validDealCardFields = (fields, customFieldIds = []) =>
  Array.isArray(fields) &&
  fields.length > 0 &&
  fields.length <= 7 &&
  new Set(fields).size === fields.length &&
  fields.every(
    key =>
      dealCardFieldOptions.some(([allowed]) => allowed === key) ||
      (/^field:[1-9]\d*$/.test(key) && customFieldIds.includes(Number(key.slice(6)))),
  );
