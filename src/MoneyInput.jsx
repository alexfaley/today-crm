import { currencySign } from './money.js';
import { useLayoutEffect, useRef } from 'react';
import { caretAfter } from './phone-mask.js';
import { formatMoneyInput, moneyDigits } from './money-mask.js';
import './money-input.css';

// today CRM: поле бюджета: пусто вместо нуля, цифры группами «1 234 567», справа ₽.
// value — число или строка, onChange получает строку цифр без пробелов ('' — пусто). Курсор после маски стоит
// за той же цифрой, что и до неё.
export default function MoneyInput({ value, onChange, className = 'field', placeholder = '', ...rest }) {
  const ref = useRef(null),
    caret = useRef(null);
  const shown = formatMoneyInput(value);
  useLayoutEffect(() => {
    if (caret.current == null || !ref.current || document.activeElement !== ref.current) return;
    ref.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });
  return (
    <span className="money-input">
      <input
        ref={ref}
        className={className}
        inputMode="numeric"
        autoComplete="off"
        placeholder={placeholder}
        {...rest}
        value={shown}
        onChange={event => {
          let raw = event.target.value,
            at = event.target.selectionStart ?? raw.length;
          // стёрли пробел между группами: цифры те же — стираем цифру слева от курсора
          if (
            event.nativeEvent?.inputType === 'deleteContentBackward' &&
            moneyDigits(raw) === moneyDigits(shown) &&
            raw.length < shown.length &&
            at > 0
          ) {
            raw = raw.slice(0, at - 1) + raw.slice(at);
            at -= 1;
          }
          const left = moneyDigits(raw.slice(0, at)).length,
            next = moneyDigits(raw);
          caret.current = caretAfter(formatMoneyInput(next), Math.min(left, next.length));
          onChange(next);
        }}
      />
      <span className="money-input-currency" aria-hidden="true">
        {currencySign()}
      </span>
    </span>
  );
}
