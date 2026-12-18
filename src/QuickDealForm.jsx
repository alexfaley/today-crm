import { t } from './i18n.js';
import { useState } from 'react';
import Select from './Select.jsx';
import './quick-deal.css';
import PhoneInput from './PhoneInput.jsx';
import MoneyInput from './MoneyInput.jsx';
import EmailInput from './EmailInput.jsx';
import { validEmail } from './phone-mask.js';
import { useNextDealName } from './deal-number.js';
import { ONE_OF_HINT, checkRequired } from './required.js';

const empty = {
  name: '',
  price: '',
  contact_first: '',
  contact_last: '',
  contact_phone: '',
  contact_email: '',
  company_name: '',
  company_address: '',
  source: '',
  tags: '',
};

export default function QuickDealForm({ stageId, stages = [], onCancel, onSubmit }) {
  const [form, setForm] = useState(empty),
    [busy, setBusy] = useState(false),
    [advanced, setAdvanced] = useState(false),
    [checkEmail, setCheckEmail] = useState(false);
  const set = (field, value) => setForm(current => Object.assign({}, current, { [field]: value }));
  // в пустом названии — серая подсказка с номером будущей сделки
  const numberName = useNextDealName();
  const input = (field, placeholder, props = {}) => (
    <input
      key={field}
      aria-label={placeholder}
      placeholder={placeholder}
      value={form[field]}
      onChange={event => set(field, event.target.value)}
      {...props}
    />
  );
  // пустую сделку не добавляем: нужно хотя бы одно поле контакта или компании — имя, фамилия,
  // телефон, почта, название компании. Пусто всё — поля краснеют после «Добавить», у кнопок строка-пояснение
  const contactFilled = [
    form.contact_first,
    form.contact_last,
    form.contact_phone,
    form.contact_email,
    form.company_name,
  ]
    .map(v => String(v ?? '').trim())
    .some(Boolean);
  const [tried, setTried] = useState(false);
  // этап — вторым полем, из рабочих этапов воронки, где сейчас сотрудник; по умолчанию первый
  const [stage, setStage] = useState(String(stageId));
  async function submit(event) {
    event.preventDefault();
    if (!contactFilled) {
      setTried(true);
      return checkRequired(event.currentTarget);
    }
    if (!validEmail(form.contact_email)) return setCheckEmail(true);
    setBusy(true);
    try {
      // название можно не писать — сервер назовёт сделку её номером
      const { contact_first: first, contact_last: last, ...rest } = form;
      await onSubmit({
        ...rest,
        contact_name: [first.trim(), last.trim()].filter(Boolean).join(' '),
        stage_id: Number(stage) || stageId,
        price: Number(form.price) || 0,
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="quick-deal-form" onSubmit={submit}>
      {input('name', t('Название'), { autoFocus: true, maxLength: 255, placeholder: numberName || t('Название') })}
      {stages.length > 1 && (
        <Select
          className="field quick-deal-stage"
          aria-label={t('Этап')}
          value={stage}
          onChange={event => setStage(event.target.value)}
        >
          {[...stages]
            .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
            .map(s => (
              <option key={s.id} value={String(s.id)}>
                {s.name}
              </option>
            ))}
        </Select>
      )}
      <MoneyInput className="" aria-label={t('Бюджет')} value={form.price} onChange={value => set('price', value)} />
      <div className="quick-deal-group">
        {input('contact_first', t('Контакт: Имя'), { maxLength: 120, 'data-one-of': 'quick' })}
        {input('contact_last', t('Контакт: Фамилия'), { maxLength: 120, 'data-one-of': 'quick' })}
        <PhoneInput
          className=""
          data-one-of="quick"
          aria-label={t('Контакт: Телефон')}
          value={form.contact_phone}
          onChange={value => set('contact_phone', value)}
        />
        <EmailInput
          className=""
          data-one-of="quick"
          aria-label={t('Контакт: Email')}
          placeholder={t('Контакт: Email')}
          value={form.contact_email}
          showError={checkEmail}
          onChange={value => set('contact_email', value)}
        />
      </div>
      <div className="quick-deal-group">
        {input('company_name', t('Компания: Название'), { maxLength: 255, 'data-one-of': 'quick' })}
        {input('company_address', t('Компания: Адрес'), { maxLength: 500 })}
      </div>
      {advanced && (
        <div className="quick-deal-group">
          {input('source', t('Источник'), { maxLength: 255 })}
          {input('tags', t('Теги через запятую'), { maxLength: 1000 })}
        </div>
      )}
      {tried && !contactFilled && (
        <p className="one-of-hint" role="alert">
          {ONE_OF_HINT}
        </p>
      )}
      <div className="quick-deal-actions">
        <button className="quick-deal-submit btn btn-primary" disabled={busy}>
          {busy ? t('Добавляем…') : t('Добавить')}
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          {t('Отменить')}
        </button>
        <button
          type="button"
          className="quick-deal-settings"
          onClick={() => setAdvanced(value => !value)}
          aria-expanded={advanced}
        >
          {t('Настройки ⚙')}
        </button>
      </div>
    </form>
  );
}
