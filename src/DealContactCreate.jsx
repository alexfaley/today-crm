import { t } from './i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import FieldAdd from './FieldAdd.jsx';
import { Contact } from './icons.jsx';
import CustomValueInput from './CustomValueInput.jsx';
import { useRecordSearch } from './record-search.js';
import PhoneInput from './PhoneInput.jsx';
import EmailInput from './EmailInput.jsx';
import { validEmail } from './phone-mask.js';
import { ONE_OF_HINT, checkRequired } from './required.js';
// today CRM: новый контакт прямо в карточке сделки: имя, компания (подставлена компания сделки),
// телефоны, почта, должность и свои поля. Компания: не меняли — компания сделки; выбрали — эта; вписали новое
// название — создаётся (такое же есть — берётся оно); очистили — без компании. Сделка без компании получает компанию
// контакта, с другой компанией — остаётся при своей, пока не отметить «Сделать компанией сделки».

// onAddField — администратор создаёт новое поле контакта прямо здесь: строка «+ поле контакта»
export default function DealContactCreate({
  deal,
  contactFields = [],
  busy,
  onCreate,
  onCancel,
  onPickExisting,
  onAddField,
}) {
  const formId = useId();
  const rootRef = useRef(null),
    firstRef = useRef(null);
  // форма открывается ниже видимой части карточки: показываем её и ставим курсор в «Имя»
  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: 'nearest' });
    firstRef.current?.focus({ preventScroll: true });
    firstRef.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const [addingField, setAddingField] = useState(false);
  const [draft, setDraft] = useState({ first: '', last: '', phone: '', work_phone: '', email: '', position: '' }),
    [checkEmail, setCheckEmail] = useState(false),
    [custom, setCustom] = useState({}),
    [companyText, setCompanyText] = useState(deal.company_name || ''),
    [companyPick, setCompanyPick] = useState(deal.company_id ? { id: deal.company_id, name: deal.company_name } : null),
    [companyOpen, setCompanyOpen] = useState(false),
    [attach, setAttach] = useState(false);
  const typed = companyText.trim();
  const found = useRecordSearch('company', typed, companyOpen && typed.length > 1 && typed !== companyPick?.name);
  const exact = found.items.find(item => item.name.toLocaleLowerCase('ru-RU') === typed.toLocaleLowerCase('ru-RU'));
  const chosen = companyPick && companyPick.name === typed ? companyPick : exact || null;
  const differs = !!deal.company_id && !!typed && chosen?.id !== deal.company_id;
  const set = key => event => setDraft(current => ({ ...current, [key]: event.target.value }));
  // Контакт: имя и фамилия — два поля; обязательно хотя бы одно поле контакта: имя, фамилия,
  // телефон, почта, компания, должность или своё поле (TG, Instagram…). Пусто всё — подсвечиваем имя, фамилию,
  // телефоны и почту (data-one-of) после нажатия «Создать».
  // подставленная компания сделки — не данные о человеке, её не считаем
  const ownCompany = typed && typed !== (deal.company_name || '') ? typed : '';
  const filled = [...Object.values(draft), ownCompany, ...Object.values(custom)].some(v => String(v ?? '').trim());
  const [tried, setTried] = useState(false);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!filled) {
      setTried(true);
      return checkRequired(event.currentTarget);
    }
    // почту с ошибкой не сохраняем
    if (!validEmail(draft.email)) return setCheckEmail(true);
    const company = !typed ? { company_id: null } : chosen ? { company_id: chosen.id } : { company_name: typed };
    const { first, last, ...rest } = draft;
    await onCreate({
      ...rest,
      first_name: first.trim(),
      last_name: last.trim(),
      ...company,
      attach_company: differs && attach,
      custom,
    });
  }
  return (
    <div ref={rootRef} className="deal-contact-new" role="form" aria-label={t('Новый контакт')}>
      <form id={formId} className="deal-contact-new-form" onSubmit={submit}>
        <div className="deal-contact-new-head">
          <span className="deal-related-avatar" aria-hidden="true">
            <Contact size="md" />
          </span>
          <input
            ref={firstRef}
            className="field"
            maxLength={120}
            placeholder={t('Имя')}
            aria-label={t('Имя нового контакта')}
            data-one-of="contact"
            value={draft.first}
            onChange={set('first')}
          />
          <input
            className="field deal-contact-new-last"
            maxLength={120}
            placeholder={t('Фамилия')}
            aria-label={t('Фамилия нового контакта')}
            data-one-of="contact"
            value={draft.last}
            onChange={set('last')}
          />
        </div>
        <div className="deal-contact-new-fields">
          <label className="deal-contact-new-row deal-contact-new-company">
            <span>{t('Компания')}</span>
            <span className="deal-contact-new-company-box">
              <input
                className="field"
                maxLength={255}
                aria-label={t('Компания нового контакта')}
                placeholder={t('Без компании')}
                value={companyText}
                onFocus={() => setCompanyOpen(true)}
                onBlur={() => setTimeout(() => setCompanyOpen(false), 150)}
                onChange={event => {
                  setCompanyText(event.target.value);
                  setCompanyOpen(true);
                }}
              />
              {companyOpen && typed.length > 1 && typed !== companyPick?.name && found.items.length > 0 && (
                <span className="deal-contact-new-suggest" role="listbox" aria-label={t('Компании')}>
                  {found.items.slice(0, 6).map(item => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      key={item.id}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => {
                        setCompanyPick({ id: item.id, name: item.name });
                        setCompanyText(item.name);
                        setCompanyOpen(false);
                      }}
                    >
                      {item.name}
                    </button>
                  ))}
                </span>
              )}
            </span>
          </label>
          {typed && !chosen && !found.loading && (
            <div className="deal-contact-new-row deal-contact-new-hint">
              <span />
              <p>
                {t('Компании «')}
                {typed}
                {t('» нет в базе — создадим новую.')}
              </p>
            </div>
          )}
          {!deal.company_id && typed && (
            <div className="deal-contact-new-row deal-contact-new-hint">
              <span />
              <p>{t('Эта компания станет и компанией сделки.')}</p>
            </div>
          )}
          {differs && (
            <div className="deal-contact-new-row deal-contact-new-hint">
              <span />
              <div>
                {t('Контакт будет из другой компании, у сделки останется «')}
                {deal.company_name}».
                <label className="deal-contact-new-attach">
                  <input
                    className="check"
                    type="checkbox"
                    checked={attach}
                    onChange={event => setAttach(event.target.checked)}
                  />
                  {t('Сделать компанией сделки')}
                </label>
              </div>
            </div>
          )}
          {[
            ['phone', t('Мобильный')],
            ['work_phone', t('Рабочий')],
          ].map(([key, label]) => (
            <label className="deal-contact-new-row" key={key}>
              <span>{label}</span>
              <PhoneInput
                ext={key === 'work_phone'}
                data-one-of="contact"
                aria-label={t('{0} телефон нового контакта', { 0: label })}
                value={draft[key]}
                onChange={value => setDraft(current => ({ ...current, [key]: value }))}
              />
            </label>
          ))}
          <label className="deal-contact-new-row">
            <span>Email</span>
            <span className="deal-contact-new-email">
              <EmailInput
                data-one-of="contact"
                aria-label={t('Email нового контакта')}
                value={draft.email}
                showError={checkEmail}
                onChange={value => setDraft(current => ({ ...current, email: value }))}
              />
            </span>
          </label>
          <label className="deal-contact-new-row">
            <span>{t('Должность')}</span>
            <input
              className="field"
              maxLength={255}
              aria-label={t('Должность нового контакта')}
              value={draft.position}
              onChange={set('position')}
            />
          </label>
          {contactFields
            .filter(field => !field.api_only)
            .map(field => (
              <label className="deal-contact-new-row" key={field.id}>
                <span title={field.name}>{field.name}</span>
                <CustomValueInput
                  field={field}
                  value={custom[field.id] || ''}
                  onChange={value => setCustom(current => ({ ...current, [field.id]: value }))}
                />
              </label>
            ))}
        </div>
      </form>
      {onAddField && (
        <div className="deal-contact-new-addrow">
          <FieldAdd
            label={t('поле контакта')}
            open={addingField}
            onClose={() => setAddingField(false)}
            onAdd={onAddField}
          />
          {!addingField && (
            <button
              type="button"
              className="deal-more-fields btn btn-ghost deal-contact-new-addfield"
              onClick={() => setAddingField(true)}
            >
              {t('+ поле контакта')}
            </button>
          )}
        </div>
      )}
      {tried && !filled && (
        <p className="one-of-hint deal-contact-new-hint-line" role="alert">
          {ONE_OF_HINT}
        </p>
      )}
      <div className="deal-contact-new-actions">
        <button type="button" className="deal-contact-new-pick btn btn-ghost" onClick={onPickExisting}>
          {t('Выбрать из существующих')}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {t('Отмена')}
        </button>
        <button form={formId} className="btn btn-primary" disabled={busy}>
          {busy ? t('Создаём…') : t('Создать')}
        </button>
      </div>
    </div>
  );
}
