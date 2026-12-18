import { useState } from 'react';
import { EMAIL_ERROR, normalizeEmail, validEmail, validEmailList } from './phone-mask.js';
import './phone-input.css';

// today CRM: поле почты: пробелы убираем и буквы делаем строчными сразу при наборе;
// без «@» или без точки после «@» — красное «Проверьте почту» после выхода из поля (или сразу, если showError).
// Сохранить такую почту нельзя: форма проверяет validEmail, сервер отвечает той же ошибкой.
// list — поле хранит одну почту или список через запятую («Почта 3»)
export default function EmailInput({
  value = '',
  onChange,
  showError = false,
  list = false,
  className = 'field',
  onBlur,
  ...rest
}) {
  const [touched, setTouched] = useState(false);
  const bad = (touched || showError) && !(list ? validEmailList(value) : validEmail(value));
  return (
    <>
      <input
        className={className + (bad ? ' is-invalid' : '')}
        type={list ? 'text' : 'email'}
        inputMode="email"
        autoComplete="email"
        maxLength={list ? 500 : 254}
        aria-invalid={bad || undefined}
        {...rest}
        value={value}
        onChange={event =>
          onChange(list ? event.target.value.replace(/[\s;]+/g, ',').toLowerCase() : normalizeEmail(event.target.value))
        }
        onBlur={event => {
          setTouched(true);
          onBlur?.(event);
        }}
      />
      {bad && (
        <span className="field-error" role="alert">
          {EMAIL_ERROR}
        </span>
      )}
    </>
  );
}
