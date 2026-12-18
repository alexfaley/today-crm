import { quiet } from './quiet.js';
import { t, tn } from './i18n.js';
import { useEffect, useState } from 'react';
import { Company, Board, Contact } from './icons.jsx';
import { money } from './money.js';
import './search-suggest.css';

// today CRM: подсказки под строкой «Поиск и фильтр» — сделки, контакты и компании, где есть введённый текст или цифры.
// По отзыву пользователя «Экоферма ×8 — чем они отличаются?»:
// компания сверху со сводкой «8 сделок · 4 открыты» (ссылки на страницу «Поиск» с готовым фильтром), под ней её сделки;
// у каждой сделки сумма, этап с цветной точкой, ответственный и дата; если совпало не название — подпись «почему нашлось»;
// внизу «Все N списком» — та же выдача на странице «Поиск».

const norm = text =>
  String(text || '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');
// подсветить слова запроса в тексте (ё и е не различаем; длина строки при замене не меняется)
export function highlight(text, query) {
  const source = String(text || ''),
    low = norm(source);
  const words = norm(query)
    .split(/\s+/)
    .filter(word => word.length >= 2);
  const marks = [];
  // слово — с начала слова записи (как ищет сервер), цифры телефона — где угодно
  const wordStart = at => at === 0 || !/[\p{L}\p{N}]/u.test(low[at - 1]);
  for (const word of words)
    for (let at = low.indexOf(word); at >= 0; at = low.indexOf(word, at + word.length))
      if (wordStart(at) || /^[\d+()\-.]+$/.test(word)) marks.push([at, at + word.length]);
  if (!marks.length) return source;
  marks.sort((a, b) => a[0] - b[0]);
  const parts = [];
  let pos = 0;
  for (const [from, to] of marks) {
    if (from < pos) continue;
    if (from > pos) parts.push(source.slice(pos, from));
    parts.push(<mark key={from}>{source.slice(from, to)}</mark>);
    pos = to;
  }
  if (pos < source.length) parts.push(source.slice(pos));
  return parts;
}

// дата изменения сделки: сегодня, вчера, дд.мм, в другой год — дд.мм.гг (время с сервера — UTC без пояса)
export function changedDay(value, now = new Date()) {
  const raw = String(value || '');
  if (!raw) return '';
  const date = new Date(raw.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z'));
  if (Number.isNaN(date.getTime())) return '';
  const day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(now) - day(date)) / 86400000);
  if (diff === 0) return t('сегодня');
  if (diff === 1) return t('вчера');
  const pad = n => String(n).padStart(2, '0');
  const short = `${pad(date.getDate())}.${pad(date.getMonth() + 1)}`;
  return date.getFullYear() === now.getFullYear() ? short : `${short}.${String(date.getFullYear()).slice(2)}`;
}

// подсказка у названия сделки: почему нашлась, если не по своему названию; а если сделка названа как компания
// (их бывает много подряд — «ООО «ЭкоФерма»» восемь раз), — её контакт, чтобы сделки различались
const reasonOf = (deal, fuzzy, inCompany) => {
  // похожие слова (опечатка) объявлены строкой над выдачей — у каждой сделки не повторяем
  if (fuzzy) return deal.contact_name ? t('контакт: {0}', { 0: deal.contact_name }) : '';
  if (deal.match_by === 'company' && !inCompany) return t('по компании: {0}', { 0: deal.company_name });
  if (deal.match_by === 'contact') return t('по контакту: {0}', { 0: deal.contact_name });
  if (deal.match_by === 'linked' && deal.match_contact) return t('по контакту: {0}', { 0: deal.match_contact });
  if (deal.contact_name && deal.company_name && norm(deal.name) === norm(deal.company_name))
    return t('контакт: {0}', { 0: deal.contact_name });
  return '';
};

// «где нашлось»: подпись поля и кусок текста под строкой подсказки, если совпало не название (ответ /api/search, found)
const FOUND_LABELS = {
  position: () => t('Должность'),
  tags: () => t('Теги'),
  phone: () => t('Телефон'),
  work_phone: () => t('Рабочий телефон'),
  email: () => t('Почта'),
  email2: () => t('Почта 2'),
  email3: () => t('Почта 3'),
  website: () => t('Сайт'),
  address: () => t('Адрес'),
  source: () => t('Источник'),
  company: () => t('Компания'),
};
// shown — поля, которые строка подсказки уже показывает сама: их не повторяем
function Found({ found, query, shown = [] }) {
  if (!found || shown.includes(found.field)) return null;
  const label = found.field === 'custom' ? found.label : FOUND_LABELS[found.field]?.();
  return (
    <small className="ss-found">
      {label && <span>{label}: </span>}
      {highlight(found.text, query)}
    </small>
  );
}

const searchUrl = params => new URLSearchParams(params).toString();

function DealRow({ deal, query, reason, showPipeline, onOpen }) {
  const open = deal.stage_kind === 'active';
  return (
    <button
      type="button"
      role="option"
      data-deal={deal.id}
      className={'ss-deal' + (open ? '' : ' is-closed')}
      onClick={onOpen}
    >
      <Board size="sm" />
      <span className="ss-main">
        <span className="ss-top">
          <b>{highlight(deal.name, query)}</b>
          {reason && <em className="ss-why">{reason}</em>}
          <span className="ss-sum">{Number(deal.price) ? money(deal.price) : '—'}</span>
        </span>
        <small>
          {open && <i className="ss-dot" style={{ background: deal.stage_color }} />}
          <span className="ss-stage">{deal.stage_name}</span>
          {[deal.owner_name, changedDay(deal.updated_at), showPipeline && deal.pipeline_name]
            .filter(Boolean)
            .map(part => ` · ${part}`)
            .join('')}
        </small>
        <Found found={deal.found} query={query} />
      </span>
    </button>
  );
}

export default function SearchSuggest({ query, api, onOpenDeal, onOpenEntity, onOpenSearch, onClose }) {
  const [result, setResult] = useState(null),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResult(null);
      return;
    }
    let live = true;
    setBusy(true);
    const timer = window.setTimeout(() => {
      api(`/search?q=${encodeURIComponent(q)}`)
        .then(r => {
          if (live) setResult(r);
        })
        .catch(quiet('подсказки поиска'))
        .finally(() => {
          if (live) setBusy(false);
        });
    }, 220);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, query]);
  if (query.trim().length < 2) return null;
  const q = query.trim();
  const go = (open, ...args) => {
    open(...args);
    onClose();
  };
  const toSearch = params => go(onOpenSearch, searchUrl(params));
  const deals = result?.deals || [],
    contacts = result?.contacts || [],
    companies = result?.companies || [];
  const fuzzy = !!result?.fuzzy;
  const showPipeline = new Set(deals.map(d => d.pipeline_name)).size > 1;
  // сделки найденных компаний стоят под своей компанией, остальные — отдельным списком
  const companyIds = new Set(companies.map(c => c.id));
  const loose = deals.filter(d => !companyIds.has(d.company_id));
  const total = result?.totals?.deals || deals.length;
  const nothing = result && !deals.length && !contacts.length && !companies.length;
  return (
    <div
      className="search-suggest"
      role="listbox"
      aria-label={t('Подсказки поиска')}
      onMouseDown={e => e.preventDefault()}
    >
      {busy && !result && <div className="search-suggest-empty">{t('Ищем…')}</div>}
      {nothing && (
        <div className="search-suggest-empty">
          {t('Ничего не найдено. Доска уже отфильтрована по «')}
          {q}».
        </div>
      )}
      {fuzzy && !nothing && <div className="search-suggest-empty">{t('Точных совпадений нет, похожие:')}</div>}
      {companies.length > 0 && (
        <section>
          <h4>{t('Компании')}</h4>
          {companies.map(company => {
            const own = deals.filter(d => d.company_id === company.id && d.stage_kind === 'active');
            const closed = company.deals_total - company.deals_open;
            return (
              <div className="ss-company" key={company.id}>
                <div className="ss-company-head">
                  <button type="button" role="option" onClick={() => go(onOpenEntity, 'company', company.id)}>
                    <Company size="sm" />
                    <span className="ss-main">
                      <b>{highlight(company.name, q)}</b>
                      <small>
                        {highlight([company.phone, company.email, company.website].filter(Boolean).join(' · '), q)}
                      </small>
                      <Found found={company.found} query={q} shown={['phone', 'email', 'website']} />
                    </span>
                  </button>
                  {company.deals_total > 0 && (
                    <span className="ss-counts">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => toSearch({ type: 'deals', co: company.id })}
                      >
                        {company.deals_total} {tn(company.deals_total, 'сделка', 'сделки', 'сделок')}
                      </button>
                      {company.deals_open > 0 && (
                        <>
                          {' · '}
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => toSearch({ type: 'deals', co: company.id, st: 'active' })}
                          >
                            {company.deals_open} {tn(company.deals_open, 'открыта', 'открыты', 'открыто')}
                          </button>
                        </>
                      )}
                    </span>
                  )}
                </div>
                {(own.length > 0 || closed > 0) && (
                  <div className="ss-company-deals">
                    {own.map(deal => (
                      <DealRow
                        key={deal.id}
                        deal={deal}
                        query={q}
                        reason={reasonOf(deal, fuzzy, true)}
                        showPipeline={showPipeline}
                        onOpen={() => go(onOpenDeal, deal.id)}
                      />
                    ))}
                    {closed > 0 && (
                      <button
                        type="button"
                        className="btn btn-ghost ss-closed"
                        onClick={() => toSearch({ type: 'deals', co: company.id, st: 'won,lost' })}
                      >
                        {t('ещё')} {closed} {tn(closed, 'закрытая', 'закрытые', 'закрытых')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}
      {loose.length > 0 && (
        <section>
          <h4>{t('Сделки')}</h4>
          {loose.map(deal => (
            <DealRow
              key={deal.id}
              deal={deal}
              query={q}
              reason={reasonOf(deal, fuzzy, false)}
              showPipeline={showPipeline}
              onOpen={() => go(onOpenDeal, deal.id)}
            />
          ))}
        </section>
      )}
      {contacts.length > 0 && (
        <section>
          <h4>{t('Контакты')}</h4>
          {contacts.map(contact => (
            <button
              type="button"
              role="option"
              key={contact.id}
              onClick={() => go(onOpenEntity, 'contact', contact.id)}
            >
              <Contact size="sm" />
              <span className="ss-main">
                <b>{highlight(contact.name, q)}</b>
                <small>
                  {highlight(
                    [contact.company_name, contact.position, contact.phone, contact.email].filter(Boolean).join(' · '),
                    q,
                  )}
                </small>
                <Found found={contact.found} query={q} shown={['company', 'position', 'phone', 'email']} />
              </span>
            </button>
          ))}
        </section>
      )}
      {total > 0 && (
        <div className="ss-foot">
          <span>{t('Сделок найдено: {0}', { 0: total })}</span>
          <button type="button" className="btn btn-ghost" onClick={() => toSearch({ q, type: 'deals' })}>
            {t('Все {0} списком →', { 0: total })}
          </button>
        </div>
      )}
    </div>
  );
}
