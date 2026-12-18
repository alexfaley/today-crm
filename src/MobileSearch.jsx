// today CRM, телефон: поиск по всей базе («поиск — отдельная самобытная сущность, ищет по всем
// полям, может, ему срочно нужно найти контакт клиента»). Тот же умный поиск, что на компьютере (/api/search):
// слова в любом порядке, опечатки, раскладка, транслит. Итоги группами, у контакта — трубка. Пусто — недавнее.
import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { money } from './money.js';
import { readRecent } from './recent.js';
import { Board, Close, Search } from './icons.jsx';
import { CallButton, MobileTop, initials } from './MobileParts.jsx';

export default function MobileSearch({ api, auth, onBack, onOpenDeal, onOpenEntity }) {
  const [q, setQ] = useState(''),
    [result, setResult] = useState(null),
    [loading, setLoading] = useState(false);
  const input = useRef(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) {
      setResult(null);
      return undefined;
    }
    let live = true;
    setLoading(true);
    const timer = setTimeout(() => {
      api('/search?q=' + encodeURIComponent(text) + '&limit=20')
        .then(data => live && setResult(data))
        .catch(() => live && setResult({ deals: [], contacts: [], companies: [] }))
        .finally(() => live && setLoading(false));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, api]);
  const recent = readRecent(auth.id).slice(0, 8);
  const empty = result && !result.deals.length && !result.contacts.length && !result.companies.length;
  return (
    <div className="m-screen m-search">
      <MobileTop title={t('Поиск')} onBack={onBack} />
      <div className="m-find">
        <label className="m-find-field is-input">
          <Search size="lg" />
          <input
            ref={input}
            type="search"
            enterKeyHint="search"
            aria-label={t('Поиск по всей базе')}
            placeholder={t('Контакт, телефон, сделка…')}
            value={q}
            onChange={event => setQ(event.target.value)}
          />
          {q && (
            <button type="button" className="m-find-clear" aria-label={t('Очистить поиск')} onClick={() => setQ('')}>
              <Close size="md" />
            </button>
          )}
        </label>
        <p className="m-find-hint">{t('Ищет везде: имена, телефоны, почта, Telegram, компании, сделки и их поля')}</p>
      </div>
      <div className="m-scroll">
        {!result && !loading && recent.length > 0 && (
          <section className="m-group">
            <h2 className="m-group-title">{t('Недавнее')}</h2>
            {recent.map(item => (
              <button
                key={item.kind + item.id}
                type="button"
                className="m-row"
                onClick={() => (item.kind === 'deal' ? onOpenDeal(item.id) : onOpenEntity(item.kind, item.id))}
              >
                <span className="m-badge-box">{item.kind === 'deal' ? <Board size="sm" /> : initials(item.name)}</span>
                <span className="m-row-body">
                  <b>{item.name || `#${item.id}`}</b>
                  <small>{t({ deal: 'сделка', contact: 'контакт', company: 'компания' }[item.kind])}</small>
                </span>
              </button>
            ))}
          </section>
        )}
        {loading && !result && <p className="m-empty">{t('Ищем…')}</p>}
        {empty && <p className="m-empty">{t('Ничего не нашлось.')}</p>}
        {result?.fuzzy && !empty && <p className="m-find-hint m-fuzzy">{t('Точных совпадений нет, похожие:')}</p>}
        {result?.contacts.length > 0 && (
          <section className="m-group">
            <h2 className="m-group-title">
              {t('Контакты')} · {result.totals?.contacts ?? result.contacts.length}
            </h2>
            {result.contacts.map(c => (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                className="m-row"
                onClick={() => onOpenEntity('contact', c.id)}
                onKeyDown={event => event.key === 'Enter' && onOpenEntity('contact', c.id)}
              >
                <span className="m-badge-box">{initials(c.name)}</span>
                <span className="m-row-body">
                  <b>{c.name}</b>
                  {(c.company_name || c.position) && (
                    <small>{[c.company_name, c.position].filter(Boolean).join(' · ')}</small>
                  )}
                  {(c.phone || c.email) && <small className="m-row-hit">{c.phone || c.email}</small>}
                </span>
                <CallButton phone={c.phone} label={c.name} />
              </div>
            ))}
          </section>
        )}
        {result?.deals.length > 0 && (
          <section className="m-group">
            <h2 className="m-group-title">
              {t('Сделки')} · {result.totals?.deals ?? result.deals.length}
            </h2>
            {result.deals.map(d => (
              <button data-deal={d.id} key={d.id} type="button" className="m-row" onClick={() => onOpenDeal(d.id)}>
                <span className="m-badge-box">
                  <Board size="sm" />
                </span>
                <span className="m-row-body">
                  <b>{d.name}</b>
                  <small>{[d.stage_name, d.price ? money(d.price) : ''].filter(Boolean).join(' · ')}</small>
                  {(d.contact_name || d.company_name) && (
                    <small className="m-row-hit">{[d.contact_name, d.company_name].filter(Boolean).join(' · ')}</small>
                  )}
                </span>
              </button>
            ))}
          </section>
        )}
        {result?.companies.length > 0 && (
          <section className="m-group">
            <h2 className="m-group-title">
              {t('Компании')} · {result.totals?.companies ?? result.companies.length}
            </h2>
            {result.companies.map(c => (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                className="m-row"
                onClick={() => onOpenEntity('company', c.id)}
                onKeyDown={event => event.key === 'Enter' && onOpenEntity('company', c.id)}
              >
                <span className="m-badge-box">{initials(c.name)}</span>
                <span className="m-row-body">
                  <b>{c.name}</b>
                  {(c.phone || c.email) && <small className="m-row-hit">{c.phone || c.email}</small>}
                </span>
                <CallButton phone={c.phone} label={c.name} />
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
