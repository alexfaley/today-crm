import { t } from './i18n.js';
import { useLayoutEffect, useRef } from 'react';
import { PHONE_PLACEHOLDER, caretAfter, splitExt, typePhone } from './phone-mask.js';
import './phone-input.css';

// today CRM: поле телефона с маской +7 (___) ___-__-__ (src/phone-mask.js).
// Маска растёт по мере набора, «8» и «7» в начале — код страны. Номер с «+» и другим кодом — без маски.
// Стёрли скобку или дефис — стирается цифра перед ними, курсор не прыгает в конец.
// ext — рабочий телефон: рядом поле «доб.», значение хранится одной строкой «+7 (495) 123-45-67 доб. 12».
export default function PhoneInput({ value = '', onChange, ext = false, className = 'field', ...rest }) {
  const ref = useRef(null),
    caret = useRef(null);
  const parts = ext ? splitExt(value) : { main: String(value ?? ''), ext: '' };
  const emit = (main, add) => onChange(add ? t('{0} доб. {1}', { 0: main, 1: add }).trim() : main);
  useLayoutEffect(() => {
    if (caret.current == null || !ref.current || document.activeElement !== ref.current) return;
    ref.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });
  const change = event => {
    const input = event.target,
      raw = input.value,
      at = input.selectionStart ?? raw.length,
      paste = event.nativeEvent?.inputType === 'insertFromPaste';
    let text = raw,
      digitsLeft = raw.slice(0, at).replace(/\D/g, '').length;
    const before = parts.main;
    // стёрли знак маски: цифры те же, строка короче — стираем цифру слева от курсора
    if (
      event.nativeEvent?.inputType === 'deleteContentBackward' &&
      raw.replace(/\D/g, '') === before.replace(/\D/g, '') &&
      raw.length < before.length &&
      digitsLeft > 1
    ) {
      let seen = 0,
        cut = -1;
      for (let i = 0; i < raw.length; i++) if (/\d/.test(raw[i]) && ++seen === digitsLeft) cut = i;
      if (cut >= 0) {
        text = raw.slice(0, cut) + raw.slice(cut + 1);
        digitsLeft -= 1;
      }
    }
    // вставили номер с «доб.» в рабочий телефон — добавочный уходит в своё поле
    let add = parts.ext;
    if (ext && paste) {
      const split = splitExt(text);
      if (split.ext) {
        text = split.main;
        add = split.ext;
      }
    }
    const next = typePhone(text, before, { paste });
    // маска добавила «7» в начало (набрали первую цифру без кода) — курсор на одну цифру правее
    const shift = !/^[+78]/.test(text.trim()) && next.startsWith('+7') && /\d/.test(text) ? 1 : 0;
    caret.current = next === text ? at : caretAfter(next, digitsLeft + shift);
    emit(next, add);
  };
  const field = (
    <input
      ref={ref}
      className={className}
      type="tel"
      inputMode="tel"
      autoComplete="tel"
      maxLength={80}
      placeholder={PHONE_PLACEHOLDER}
      {...rest}
      value={parts.main}
      onChange={change}
    />
  );
  if (!ext) return field;
  return (
    <span className="phone-input-ext">
      {field}
      <input
        className={className + ' phone-input-ext-number'}
        inputMode="numeric"
        maxLength={6}
        placeholder={t('доб.')}
        aria-label={rest['aria-label'] ? t('{0}: добавочный', { 0: rest['aria-label'] }) : t('Добавочный')}
        value={parts.ext}
        onChange={event => emit(parts.main, event.target.value.replace(/\D/g, '').slice(0, 6))}
        onKeyDown={rest.onKeyDown}
      />
    </span>
  );
}
