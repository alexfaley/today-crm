// today CRM, телефон: общие части мобильных экранов — шапка, крупная строка поиска
// (поиск — отдельная заметная сущность), кнопка звонка.
import { t } from './i18n.js';
import { telLink } from './phone-mask.js';
import { Back, Call, Menu, Search } from './icons.jsx';

// первый номер из строки «+7 …, +7 …»
export const firstPhone = raw =>
  String(raw ?? '')
    .split(/[,;\n]+/)[0]
    .trim();

// буквы для кружка: «Анна Морозова» → «АМ», «ООО «СтройМастер»» → «С» (без формы собственности и кавычек)
const LEGAL = new Set(['ооо', 'оао', 'зао', 'пао', 'ао', 'ип', 'нко', 'llc', 'ltd', 'inc']);
export const initials = name =>
  String(name || '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word && !LEGAL.has(word.toLowerCase()))
    .slice(0, 2)
    .map(word => word[0].toUpperCase())
    .join('');

export function MobileTop({ title, onMenu, onBack, children }) {
  return (
    <header className="m-top">
      {onBack ? (
        <button type="button" className="m-icon" aria-label={t('Назад')} onClick={onBack}>
          <Back size="lg" />
        </button>
      ) : (
        <button type="button" className="m-icon" aria-label={t('Открыть меню')} onClick={onMenu}>
          <Menu size="lg" />
        </button>
      )}
      {title && <h1 className="m-title">{title}</h1>}
      {children}
    </header>
  );
}

// строка поиска на экранах задач и сделок: касание открывает поиск по всей базе
export function FindBar({ onOpen }) {
  return (
    <div className="m-find">
      <button type="button" className="m-find-field" onClick={onOpen}>
        <Search size="lg" />
        <span>{t('Контакт, телефон, сделка…')}</span>
      </button>
    </div>
  );
}

export function CallButton({ phone, label }) {
  const href = telLink(firstPhone(phone));
  if (!href) return null;
  return (
    <a
      className="m-icon m-icon-line"
      href={href}
      aria-label={t('Позвонить: {0}', { 0: label || firstPhone(phone) })}
      onClick={event => event.stopPropagation()}
    >
      <Call size="md" />
    </a>
  );
}
