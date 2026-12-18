import { t, intlLocale, tn } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { Back, Check, Copy, History, Merge, Undo, Close } from './icons.jsx';
import './duplicates.css';

// Дубли контактов и компаний: группы похожих записей, слияние с выбором значения по каждому полю, история с откатом.
// Сервер — server/duplicates.js. После слияния внизу «Отменить» (как у удаления), из истории откат — 30 дней.

const FIELDS = {
  contact: [
    ['name', t('Имя')],
    ['company_id', t('Компания')],
    ['owner_id', t('Ответственный')],
    ['phone', t('Мобильный')],
    ['work_phone', t('Рабочий')],
    ['email', 'Email'],
    ['email2', t('Почта 2')],
    ['email3', t('Почта 3')],
    ['position', t('Должность')],
    ['tags', t('Теги')],
    ['notes', t('Примечание')],
  ],
  company: [
    ['name', t('Название')],
    ['owner_id', t('Ответственный')],
    ['website', t('Сайт')],
    ['address', t('Адрес')],
    ['phone', t('Телефон')],
    ['email', 'Email'],
    ['email2', t('Почта 2')],
    ['email3', t('Почта 3')],
    ['tags', t('Теги')],
    ['notes', t('Примечание')],
  ],
};
// поля, где можно оставить всё сразу: номера, адреса почты, теги и примечания не теряются
const MULTI = ['phone', 'work_phone', 'email', 'email2', 'email3', 'tags', 'notes'];
const TITLES = {
  contact: ['Дубли контактов', 'контакты', 'Контакты'],
  company: ['Дубли компаний', 'компании', 'Компании'],
};

const plural = (n, one, few, many) => tn(n, one, few, many);
const counted = (n, forms) => `${n} ${plural(n, ...forms)}`;
const day = value =>
  value ? new Date(String(value).replace(' ', 'T') + 'Z').toLocaleDateString(intlLocale(), { dateStyle: 'short' }) : '';
// один и тот же номер в разном написании (8 и +7, скобки, пробелы) — одно значение
const phoneKey = text => {
  let digits = text.replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
  if (digits.length === 10 && digits[0] === '9') digits = '7' + digits;
  return digits.length >= 7 ? digits : text.toLocaleLowerCase('ru');
};
const isPhone = field => field === 'phone' || field === 'work_phone';
const sameKey = (field, text) =>
  isPhone(field)
    ? String(text)
        .split(/\s*[,;]\s*/)
        .map(phoneKey)
        .sort()
        .join(',')
    : String(text).trim().toLocaleLowerCase('ru');
const joinAll = (field, values) => {
  if (field === 'notes') return values.join('\n\n');
  const parts = values.flatMap(text => text.split(/\s*[,;]\s*/)).filter(Boolean);
  const key = part => (isPhone(field) ? phoneKey(part) : part.toLocaleLowerCase('ru'));
  return [...new Map(parts.map(part => [key(part), part])).values()].join(', ');
};
const display = (item, field) =>
  field === 'owner_id' ? item.owner_name || '' : field === 'company_id' ? item.company_name || '' : item[field] || '';
const linked = item =>
  [
    item.deals_count && counted(item.deals_count, ['сделка', 'сделки', 'сделок']),
    item.contacts_count && counted(item.contacts_count, ['контакт', 'контакта', 'контактов']),
    item.tasks_count && counted(item.tasks_count, ['задача', 'задачи', 'задач']),
    item.notes_count && counted(item.notes_count, ['примечание', 'примечания', 'примечаний']),
    item.files_count && counted(item.files_count, ['файл', 'файла', 'файлов']),
  ]
    .filter(Boolean)
    .join(' · ') || t('ничего не привязано');
const weight = item =>
  (item.deals_count || 0) * 4 + (item.contacts_count || 0) * 2 + (item.tasks_count || 0) + (item.notes_count || 0);

export default function Duplicates({ kind, api, customFields = [], onClose, onOpen, onMerged, onError }) {
  const [tab, setTab] = useState('found'),
    [groups, setGroups] = useState(null),
    [history, setHistory] = useState([]),
    [merging, setMerging] = useState(null),
    [busy, setBusy] = useState(false);
  const [title, many, Many] = TITLES[kind].map(text => t(text));
  const load = async () => {
    try {
      const [found, done] = await Promise.all([
        api('/duplicates?kind=' + kind),
        api('/merges?kind=' + kind).catch(() => []),
      ]);
      setGroups(found);
      setHistory(done);
    } catch (error) {
      onError(error);
      setGroups([]);
    }
  };
  const loadOnOpen = useEffectEvent(() => load());
  useEffect(() => {
    loadOnOpen();
  }, [kind]);
  const close = useEffectEvent(() => onClose());
  useEffect(() => {
    const key = event => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  const dismiss = async group => {
    setBusy(true);
    try {
      await api('/duplicates/dismiss', { method: 'POST', body: { kind, ids: group.ids } });
      setGroups(list => list.filter(item => item !== group));
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const undoMerge = async merge => {
    setBusy(true);
    try {
      await api(`/merges/${merge.id}/undo`, { method: 'POST' });
      await load();
      await onMerged();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="modal dupes-panel" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head">
          {merging ? (
            <button type="button" className="dupes-back btn btn-ghost" onClick={() => setMerging(null)}>
              <Back size="sm" /> {t('К списку')}
            </button>
          ) : (
            <h2>{title}</h2>
          )}
          <button type="button" aria-label={t('Закрыть')} onClick={onClose}>
            <Close size="md" />
          </button>
        </header>
        {merging ? (
          <MergeForm
            kind={kind}
            api={api}
            group={merging}
            customFields={customFields.filter(field => field.entity_type === kind)}
            onError={onError}
            onDone={async () => {
              setMerging(null);
              await load();
              await onMerged();
            }}
          />
        ) : (
          <>
            <div className="dupes-tabs btn-group" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'found'}
                className={'btn' + (tab === 'found' ? ' selected' : '')}
                onClick={() => setTab('found')}
              >
                <Copy size="sm" /> {t('Найдено')}
                {groups?.length ? ` · ${groups.length}` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'history'}
                className={'btn' + (tab === 'history' ? ' selected' : '')}
                onClick={() => setTab('history')}
              >
                <History size="sm" /> {t('История')}
              </button>
            </div>
            <div className="dupes-body">
              {tab === 'found' && groups === null && (
                <p className="dupes-empty">
                  {t('Ищем похожие')} {many}…
                </p>
              )}
              {tab === 'found' && groups?.length === 0 && (
                <p className="dupes-empty">
                  {t(
                    'Дублей не нашли. Сравниваем телефоны в любом написании, почту, ИНН, сайт и название без «ООО» и кавычек.',
                  )}
                </p>
              )}
              {tab === 'found' &&
                groups?.map(group => (
                  <article className="dupes-group" key={group.ids.join('-')}>
                    <header>
                      <span className="dupes-reasons">
                        {group.reasons.map(reason => (
                          <b key={reason}>{t(reason)}</b>
                        ))}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => dismiss(group)}
                      >
                        {t('Это разные')}
                      </button>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => setMerging(group)}>
                        <Merge size="sm" /> {t('Объединить')}
                      </button>
                    </header>
                    {group.items.map(item => (
                      <div className="dupes-item" key={item.id}>
                        <button type="button" className="dupes-name" onClick={() => onOpen(item.id)}>
                          {item.name}
                        </button>
                        <span>
                          {[item.phone, item.email, item.company_name || item.website].filter(Boolean).join(' · ')}
                        </span>
                        <small>
                          {linked(item)}
                          {item.owner_name ? ` · ${item.owner_name}` : ''}
                          {item.created_at ? t(' · создан {0}', { 0: day(item.created_at) }) : ''}
                        </small>
                      </div>
                    ))}
                  </article>
                ))}
              {tab === 'history' && !history.length && (
                <p className="dupes-empty">
                  {Many} {t('ещё не объединяли.')}
                </p>
              )}
              {tab === 'history' &&
                history.map(merge => (
                  <div className={'dupes-history' + (merge.undone_at ? ' undone' : '')} key={merge.id}>
                    <span>
                      {merge.label}
                      <small>
                        {day(merge.created_at)}
                        {merge.user_name ? ` · ${merge.user_name}` : ''}
                        {merge.undone_at ? t(' · отменено {0}', { 0: day(merge.undone_at) }) : ''}
                      </small>
                    </span>
                    {!merge.undone_at && (
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => undoMerge(merge)}>
                        <Undo size="sm" /> {t('Откатить')}
                      </button>
                    )}
                  </div>
                ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

// Слияние группы: главная запись и значение каждого поля — щелчком по варианту
function MergeForm({ kind, api, group, customFields, onError, onDone }) {
  const items = group.items;
  const [mainId, setMainId] = useState(() => [...items].sort((a, b) => weight(b) - weight(a) || a.id - b.id)[0].id);
  const main = items.find(item => item.id === mainId),
    others = items.filter(item => item.id !== mainId);
  const fields = FIELDS[kind];

  // варианты поля: разные непустые значения записей; для телефонов, почты, тегов, примечаний — ещё «всё вместе»
  const options = field => {
    const seen = new Map();
    for (const item of [main, ...others]) {
      const raw = item[field];
      if (raw === null || raw === undefined || raw === '') continue;
      const key = sameKey(field, raw);
      if (!seen.has(key)) seen.set(key, { value: raw, label: display(item, field) || String(raw) });
    }
    const list = [...seen.values()];
    if (MULTI.includes(field) && list.length > 1) {
      const all = joinAll(
        field,
        list.map(option => String(option.value)),
      );
      list.push({ value: all, label: t('Все вместе'), all: true });
    }
    return list;
  };
  const customOptions = fieldId => {
    const seen = new Map();
    for (const item of [main, ...others]) {
      const raw = item.custom?.[fieldId];
      if (raw && !seen.has(raw.toLocaleLowerCase('ru')))
        seen.set(raw.toLocaleLowerCase('ru'), { value: raw, label: raw });
    }
    return [...seen.values()];
  };
  const pickDefault = list => (list.find(option => option.all) || list[0])?.value ?? '';
  const defaults = () => ({
    values: Object.fromEntries(fields.map(([field]) => [field, pickDefault(options(field))])),
    custom: Object.fromEntries(customFields.map(field => [field.id, pickDefault(customOptions(field.id))])),
  });
  // выбор хранится отдельно для каждой главной записи: сменили главную — значения по умолчанию берутся от неё
  const [choices, setChoices] = useState({}),
    [busy, setBusy] = useState(false);
  const current = choices[mainId] || defaults();
  const setChoice = next => setChoices(all => ({ ...all, [mainId]: next }));

  const rows = fields.filter(([field]) => options(field).length > 0);
  const customRows = customFields.filter(field => customOptions(field.id).length > 0);
  const totals = others.reduce(
    (sum, item) => ({
      deals: sum.deals + (item.deals_count || 0),
      contacts: sum.contacts + (item.contacts_count || 0),
      tasks: sum.tasks + (item.tasks_count || 0),
      notes: sum.notes + (item.notes_count || 0),
      files: sum.files + (item.files_count || 0),
    }),
    { deals: 0, contacts: 0, tasks: 0, notes: 0, files: 0 },
  );
  const carried =
    [
      totals.deals && counted(totals.deals, ['сделка', 'сделки', 'сделок']),
      totals.contacts && counted(totals.contacts, ['контакт', 'контакта', 'контактов']),
      totals.tasks && counted(totals.tasks, ['задача', 'задачи', 'задач']),
      totals.notes && counted(totals.notes, ['примечание', 'примечания', 'примечаний']),
      totals.files && counted(totals.files, ['файл', 'файла', 'файлов']),
    ]
      .filter(Boolean)
      .join(', ') || t('только история изменений');

  const submit = async event => {
    event.preventDefault();
    setBusy(true);
    try {
      await api('/merge', {
        method: 'POST',
        body: {
          kind,
          target_id: mainId,
          source_ids: others.map(item => item.id),
          values: Object.fromEntries(
            fields.map(([field]) => [
              field,
              ['owner_id', 'company_id'].includes(field)
                ? current.values[field] || null
                : String(current.values[field] ?? ''),
            ]),
          ),
          custom: Object.fromEntries(customRows.map(field => [field.id, String(current.custom[field.id] ?? '')])),
        },
      });
      await onDone();
    } catch (error) {
      onError(error);
      setBusy(false);
    }
  };

  const optionRow = (key, label, list, selected, onPick) => (
    <div className="merge-row" key={key}>
      <span className="merge-label">{label}</span>
      <div className="merge-options" role="radiogroup" aria-label={label}>
        {list.map(option => {
          const on = String(option.value) === String(selected);
          return (
            <button
              type="button"
              role="radio"
              aria-checked={on}
              key={(option.all ? 'all:' : '') + option.value}
              className={'merge-option' + (on ? ' on' : '') + (option.all ? ' all' : '')}
              title={option.all ? String(option.value) : undefined}
              onClick={() => onPick(option.value)}
            >
              {on && <Check size="xs" />}
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <form className="merge-form" onSubmit={submit}>
      <div className="dupes-body">
        <h3>{t('Главная запись')}</h3>
        <p className="merge-hint">
          {kind === 'contact'
            ? t(
                'Остальные контакты присоединятся к ней и уйдут в корзину. Откатить слияние можно в «Истории» в течение 30 дней.',
              )
            : t(
                'Остальные компании присоединятся к ней и уйдут в корзину. Откатить слияние можно в «Истории» в течение 30 дней.',
              )}
        </p>
        <div className="merge-mains" role="radiogroup" aria-label={t('Главная запись')}>
          {items.map(item => (
            <button
              type="button"
              role="radio"
              aria-checked={item.id === mainId}
              key={item.id}
              className={'merge-main' + (item.id === mainId ? ' on' : '')}
              onClick={() => setMainId(item.id)}
            >
              <b>{item.name}</b>
              <small>{linked(item)}</small>
            </button>
          ))}
        </div>
        <h3>{t('Что оставить')}</h3>
        {rows.map(([field, label]) =>
          optionRow(field, label, options(field), current.values[field], value =>
            setChoice({ ...current, values: { ...current.values, [field]: value } }),
          ),
        )}
        {customRows.map(field =>
          optionRow('custom:' + field.id, field.name, customOptions(field.id), current.custom[field.id], value =>
            setChoice({ ...current, custom: { ...current.custom, [field.id]: value } }),
          ),
        )}
      </div>
      <footer className="merge-footer">
        <span>
          {t('Перейдут к главной записи:')} {carried}.
        </span>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          <Merge size="sm" /> {busy ? t('Объединяем…') : t('Объединить {0}', { 0: items.length })}
        </button>
      </footer>
    </form>
  );
}
