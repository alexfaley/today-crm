// today CRM: число по правилам языка интерфейса — «1 234», «1,234»
import { intlLocale } from './i18n.js';

export const formatCount = n => new Intl.NumberFormat(intlLocale()).format(Number(n) || 0);
