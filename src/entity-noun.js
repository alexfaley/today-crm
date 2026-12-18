// «контакт / контакта / контактов» и т. п. — отдельным модулем: шапка списка в main.jsx не тянет весь экран списков
const labels = {
  contact: ['контакт', 'контакта', 'контактов'],
  company: ['компания', 'компании', 'компаний'],
  all: ['запись', 'записи', 'записей'],
};
export const entityNoun = (kind, count) => tn(count, ...labels[kind]);
import { tn } from './i18n.js';
