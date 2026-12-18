import { t } from './i18n.js';
import { Important } from './icons.jsx';

// today CRM: отметка «важная задача». Важная задача в день срока стоит первой в списке задач и лежит на розовой подложке.
// size="sm" — в строке инструментов формы рядом с «Ж» и «список»
export default function ImportantToggle({ value, onChange, disabled, size, label = t('Важная задача'), hint }) {
  return (
    <button
      type="button"
      className={'important-toggle btn' + (value ? ' btn-success' : '') + (size === 'sm' ? ' btn-sm' : '')}
      aria-pressed={!!value}
      disabled={disabled}
      title={value ? t('Снять отметку') : hint || t('Важная задача: в день срока будет первой в списке задач')}
      onMouseDown={e => e.preventDefault()}
      onClick={() => onChange(!value)}
    >
      <Important size="sm" fill={value ? 'currentColor' : 'none'} />
      {label}
    </button>
  );
}
