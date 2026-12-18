import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from './icons.jsx';
import './copy-button.css';

// today CRM: значок «Скопировать» сбоку от значения поля:
// телефон, почта, tg и любые поля карточки копируются в буфер одним нажатием. Виден при наведении на строку,
// на сенсорных экранах — всегда.

// буфер обмена: Clipboard API, а где его нет (старый браузер, страница не по https) — выделенный текст и copy
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

export default function CopyButton({ value, label }) {
  const [state, setState] = useState(''),
    timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const text = String(value ?? '').trim();
  if (!text) return null;
  const copy = async event => {
    event.stopPropagation();
    const ok = await copyText(text);
    setState(ok ? 'done' : 'fail');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState(''), 1500);
  };
  return (
    <button
      type="button"
      className={'copy-button' + (state ? ` is-${state}` : '')}
      aria-label={t('Скопировать: {0}', { 0: label })}
      title={state === 'done' ? t('Скопировано') : state === 'fail' ? t('Не удалось скопировать') : t('Скопировать')}
      onClick={copy}
    >
      {state === 'done' ? <Check size="sm" /> : <Copy size="sm" />}
      <span className="copy-button-status" aria-live="polite">
        {state === 'done' ? t('Скопировано') : state === 'fail' ? t('Не удалось скопировать') : ''}
      </span>
    </button>
  );
}
