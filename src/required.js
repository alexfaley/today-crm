import { t } from './i18n.js';
// today CRM: обязательные поля (правило для всей CRM). Пустое обязательное поле выглядит обычно:
// серая рамка, своя подсказка. Нажали «Сохранить», а оно пустое, — розовая рамка и розовая подсказка «Обязательное
// поле» (текст можно задать в data-required-hint), запись не уходит. Курсор в поле подсказку прячет; заполнили —
// отметка снимается.
//
// Подключено один раз на всю CRM (installRequiredHints в main.jsx): у поля с атрибутом required браузер при отправке
// формы сам находит пустые и шлёт событие invalid — вместо системного пузыря красим поле. Кнопку «Сохранить»
// поэтому не блокируем пустыми полями: её можно нажать и увидеть, что не заполнено.
// Сверх этого — checkRequired(корень): для групп «хотя бы одно из полей» (data-one-of="группа", контакт: имя,
// фамилия, телефоны, почта; поля краснеют со своими подсказками, пояснение — строкой ONE_OF_HINT у кнопки формы)
// и для обязательных списков выбора (Select с required).
export const ONE_OF_HINT = t('Заполните хотя бы одно поле контакта');

const empty = el => !String(el.value ?? '').trim();

// hint: null — подсказку поля не меняем, только красим (поля группы «хотя бы одно» — пояснение одной строкой у кнопки)
export function markMissing(el, hint = t('Обязательное поле')) {
  if (!el) return;
  if (el.classList.contains('date-field-proxy')) {
    el.parentElement?.classList.add('is-missing');
    return;
  }
  // без подсказки поле не узнать пустым (:placeholder-shown) — ставим пробел, после заполнения вернём как было
  const own = el.getAttribute('placeholder');
  if (hint !== null || !own) {
    if (!('requiredPlaceholder' in el.dataset)) el.dataset.requiredPlaceholder = own ?? '';
    el.setAttribute('placeholder', hint === null ? ' ' : el.dataset.requiredHint || hint);
  }
  el.classList.add('is-missing');
}

export function unmarkMissing(el) {
  if (!el?.classList?.contains('is-missing')) return;
  el.classList.remove('is-missing');
  if ('requiredPlaceholder' in el.dataset) {
    el.setAttribute('placeholder', el.dataset.requiredPlaceholder);
    delete el.dataset.requiredPlaceholder;
  }
}

// группы «хотя бы одно» и обязательные списки внутри root; true — всё в порядке
export function checkRequired(root) {
  if (!root) return true;
  let ok = true;
  for (const pick of root.querySelectorAll('.pick-menu.is-required-empty')) {
    pick.classList.add('is-missing');
    ok = false;
  }
  const groups = new Map();
  for (const el of root.querySelectorAll('[data-one-of]')) {
    const key = el.dataset.oneOf;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(el);
  }
  for (const fields of groups.values()) {
    if (fields.some(el => !empty(el))) fields.forEach(unmarkMissing);
    else {
      fields.forEach(el => markMissing(el, null));
      ok = false;
    }
  }
  for (const el of root.querySelectorAll('input[required], textarea[required]'))
    if (!el.disabled && empty(el)) {
      markMissing(el);
      ok = false;
    }
  if (!ok) root.querySelector('.is-missing')?.scrollIntoView?.({ block: 'nearest' });
  return ok;
}

let installed = false;
export function installRequiredHints() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  // пустое обязательное поле при отправке формы: вместо пузыря браузера — розовая рамка и подсказка
  document.addEventListener(
    'invalid',
    event => {
      const el = event.target;
      if (!el?.validity?.valueMissing) return;
      event.preventDefault();
      markMissing(el);
    },
    true,
  );
  // поле заполнили — отметка снимается (и у всей группы «хотя бы одно»)
  document.addEventListener(
    'input',
    event => {
      const el = event.target;
      if (!el?.classList || empty(el)) return;
      unmarkMissing(el);
      const group = el.dataset?.oneOf;
      if (group)
        for (const other of document.querySelectorAll(`[data-one-of="${CSS.escape(group)}"]`)) unmarkMissing(other);
    },
    true,
  );
}
