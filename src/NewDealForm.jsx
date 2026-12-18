import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import RecordPicker from './RecordPicker.jsx';
import { Close } from './icons.jsx';
import PhoneInput from './PhoneInput.jsx';
import MoneyInput from './MoneyInput.jsx';
import EmailInput from './EmailInput.jsx';
import { validEmail } from './phone-mask.js';
import { ONE_OF_HINT, checkRequired } from './required.js';
import { useNextDealName } from './deal-number.js';
import './new-deal-form.css';
import { assignable } from './access.js';
import { api } from './api.js';
import { DuplicateHint } from './DuplicateHint.jsx';

export default function NewDealForm({ stages, users, currentUser, onClose, onSave, onOpenEntity }) {
  const activeStages = stages.filter(({ kind }) => kind === 'active');
  const [form, setForm] = useState({
    name: '',
    stage_id: activeStages[0]?.id || '',
    owner_id: currentUser.id,
    price: '',
    source: '',
    tags: '',
    description: '',
    contact_mode: 'none',
    contact_id: '',
    contact_first: '',
    contact_last: '',
    contact_phone: '',
    contact_email: '',
    company_mode: 'none',
    company_id: '',
    company_name: '',
    company_address: '',
  });
  const [busy, setBusy] = useState(false),
    [pickError, setPickError] = useState(''),
    [checkEmail, setCheckEmail] = useState(false),
    [contactTried, setContactTried] = useState(false);
  const set = (key, value) => setForm(current => Object.assign({}, current, { [key]: value }));
  // окно открыли раньше, чем пришли этапы воронки, — первый рабочий этап подставляется, как только они есть
  const firstStage = activeStages[0]?.id;
  useEffect(() => {
    if (firstStage) setForm(current => (current.stage_id ? current : { ...current, stage_id: firstStage }));
  }, [firstStage]);
  // в пустом названии — серая подсказка с номером будущей сделки; не вписали своё — так её и назовут
  const numberName = useNextDealName();
  // выбор существующей записи — поиск по всей базе на сервере
  const [picked, setPicked] = useState({ contact: '', company: '' });
  const picker = (label, kind) => (
    <label key={kind}>
      {label}
      <RecordPicker
        field
        kind={kind}
        label={label}
        allowEmpty={false}
        placeholder={kind === 'contact' ? t('Выберите контакт') : t('Выберите компанию')}
        value={form[kind + '_id']}
        display={picked[kind]}
        onChange={(id, item) => {
          set(kind + '_id', id);
          setPicked(current => ({ ...current, [kind]: item?.name || '' }));
        }}
      />
    </label>
  );
  const field = (label, key, props = {}) => (
    <label>
      {label}
      <input
        className={'field' + (props.required ? ' required-hint' : '')}
        value={form[key]}
        onChange={event => set(key, event.target.value)}
        {...props}
      />
    </label>
  );
  // сотрудники, контакты, компании — меню с поиском (общий PickMenu), короткие списки этапов — тоже им, для единого вида
  const select = (label, key, items) => (
    <div className="modal-pick">
      <span>{label}</span>
      <PickMenu
        field
        label={label}
        placement="auto"
        value={String(form[key] ?? '')}
        options={items.map(([value, title]) => ({ value: String(value), label: title }))}
        onChange={v => set(key, v)}
      />
    </div>
  );
  const contactFilled = [form.contact_first, form.contact_last, form.contact_phone, form.contact_email].some(v =>
    v.trim(),
  );
  async function submit(event) {
    event.preventDefault();
    if (busy || !activeStages.length) return;
    // новый контакт: хотя бы одно поле — имя, фамилия, телефон или почта
    if (form.contact_mode === 'new' && !contactFilled) {
      setContactTried(true);
      return checkRequired(event.currentTarget);
    }
    // меню выбора не умеет required — проверяем сами
    if (form.contact_mode === 'existing' && !form.contact_id) {
      setPickError(t('Выберите контакт'));
      return;
    }
    if (form.company_mode === 'existing' && !form.company_id) {
      setPickError(t('Выберите компанию'));
      return;
    }
    // почту с ошибкой не сохраняем
    if (form.contact_mode === 'new' && !validEmail(form.contact_email)) {
      setCheckEmail(true);
      return;
    }
    setPickError('');
    setBusy(true);
    try {
      const data = {
        name: form.name.trim(),
        stage_id: Number(form.stage_id),
        owner_id: Number(form.owner_id),
        price: Number(form.price) || 0,
        source: form.source,
        tags: form.tags,
        description: form.description,
        contact_id: form.contact_mode === 'existing' ? Number(form.contact_id) || null : null,
        contact_name:
          form.contact_mode === 'new'
            ? [form.contact_first.trim(), form.contact_last.trim()].filter(Boolean).join(' ')
            : '',
        contact_phone: form.contact_mode === 'new' ? form.contact_phone : '',
        contact_email: form.contact_mode === 'new' ? form.contact_email : '',
        company_id: form.company_mode === 'existing' ? Number(form.company_id) || null : null,
        company_name: form.company_mode === 'new' ? form.company_name : '',
        company_address: form.company_mode === 'new' ? form.company_address : '',
      };
      await onSave(data);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <aside className="modal new-deal-panel" role="dialog" aria-modal="true" aria-label={t('Новая сделка')}>
        <div className="modal-head">
          <h2>{t('Новая сделка')}</h2>
          <button type="button" aria-label={t('Закрыть')} onClick={onClose} disabled={busy}>
            <Close size="md" />
          </button>
        </div>
        {/* Панель целиком на экране при открытии: короткие поля парами, описание в две строки,
            кнопки закреплены внизу — прокручиваются только поля, если раскрыть «Создать новый контакт» */}
        <form className="modal-form new-deal-form" onSubmit={submit}>
          <div className="new-deal-body">
            {field(t('Название сделки'), 'name', {
              autoFocus: true,
              maxLength: 255,
              placeholder: numberName || t('Название сделки'),
            })}
            <div className="new-deal-pair">
              {select(
                t('Этап'),
                'stage_id',
                activeStages.map(stage => [stage.id, stage.name]),
              )}
              <label>
                {t('Бюджет')}
                <MoneyInput aria-label={t('Бюджет')} value={form.price} onChange={value => set('price', value)} />
              </label>
            </div>
            <div className="new-deal-pair">
              {select(
                t('Ответственный'),
                'owner_id',
                assignable(users).map(user => [user.id, user.name]),
              )}
              {field(t('Источник'), 'source', { maxLength: 255, placeholder: t('Сайт, рекомендация…') })}
            </div>
            <div className="new-deal-pair">
              {select(t('Контакт'), 'contact_mode', [
                ['none', t('Без контакта')],
                ['existing', t('Из списка')],
                ['new', t('Создать новый')],
              ])}
              {select(t('Компания'), 'company_mode', [
                ['none', t('Без компании')],
                ['existing', t('Из списка')],
                ['new', t('Создать новую')],
              ])}
            </div>
            {form.contact_mode === 'existing' && picker(t('Контакт из списка'), 'contact')}
            {form.contact_mode === 'new' && (
              <div className="new-deal-group">
                <div className="new-deal-pair">
                  {field(t('Имя'), 'contact_first', { maxLength: 120, 'data-one-of': 'contact' })}
                  {field(t('Фамилия'), 'contact_last', { maxLength: 120, 'data-one-of': 'contact' })}
                </div>
                {contactTried && !contactFilled && (
                  <p className="one-of-hint" role="alert">
                    {ONE_OF_HINT}
                  </p>
                )}
                <div className="new-deal-pair">
                  <label>
                    {t('Телефон')}
                    <PhoneInput
                      data-one-of="contact"
                      value={form.contact_phone}
                      onChange={value => set('contact_phone', value)}
                    />
                  </label>
                  <label>
                    Email
                    <EmailInput
                      data-one-of="contact"
                      value={form.contact_email}
                      showError={checkEmail}
                      onChange={value => set('contact_email', value)}
                    />
                  </label>
                </div>
              </div>
            )}
            {form.company_mode === 'existing' && picker(t('Компания из списка'), 'company')}
            {form.company_mode === 'new' && (
              <div className="new-deal-group">
                {field(t('Название компании'), 'company_name', { maxLength: 255 })}
                {/* похожее название — только подсказка, создать можно */}
                {onOpenEntity && (
                  <DuplicateHint
                    api={api}
                    kind="company"
                    form={{ name: form.company_name }}
                    onOpen={id => onOpenEntity('company', id)}
                  />
                )}
                {field(t('Адрес'), 'company_address', { maxLength: 500 })}
              </div>
            )}
            {field(t('Теги'), 'tags', { maxLength: 1000, placeholder: t('Через запятую') })}
            <label>
              {t('Описание')}
              <textarea
                className="field"
                rows={5}
                value={form.description}
                maxLength={10000}
                onChange={event => set('description', event.target.value)}
              />
            </label>
            {!activeStages.length && <p className="new-deal-error">{t('В этой воронке нет активного этапа.')}</p>}
            {pickError && (
              <p className="new-deal-error" role="alert">
                {pickError}
              </p>
            )}
          </div>
          <div className="modal-actions new-deal-actions">
            <button type="button" onClick={onClose} disabled={busy}>
              {t('Отмена')}
            </button>
            <button className="btn btn-primary" type="submit" disabled={busy || !activeStages.length}>
              {busy ? t('Создаём…') : t('Создать сделку')}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
