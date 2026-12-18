import { quiet } from './quiet.js';
import { money as formatMoney } from './money.js';
import { t as tr, intlLocale, tn } from './i18n.js';
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { REPORT_TAB_KEY, effectiveReportTab, reportTabs, storedReportTab } from './report-tabs.js';
import { can } from './access.js';
import { Warning, Done, ChevronDown, Copy, Menu, Sliders, Close, Cancel, Info, Add } from './icons.jsx';
import './reports.css';
import Pick, { PipelinePick } from './ReportPick.jsx';
import JournalTab from './JournalTab.jsx';
import DayTab from './ReportDay.jsx';
import Select from './Select.jsx';
import DateField from './DateField.jsx';
import TimeField from './TimeField.jsx';
import ListMore from './ListMore.jsx';
import { useDismiss } from './use-dismiss.js';
import { writeLocal } from './storage.js';
import DealLink from './DealLink.jsx';

// длинные списки отчёта (брошенные, «Контроль», сделки причин отказа) — страницами с сервера (фильтры считает сервер, автоподгрузка с запасом). Первая порция пришла с отчётом (parts=1), следующие —
// /report-rows по номеру ответа rows_token; фильтры списка — params. Следующую страницу ListMore просит заранее
// (src/load-ahead.js): пока человек листает, порция уже пришла. Отчёт обновился — onStale
const REPORT_PAGE = 200;
const ReportRows = createContext({ api: null, token: '', onStale: () => {} });
function useReportRows(list, params, initial) {
  const { api, token, onStale } = useContext(ReportRows);
  const key = `${token}|${list}|${params}`;
  const [state, setState] = useState(null),
    [loading, setLoading] = useState(false);
  const load = (offset, forKey, before) => {
    setLoading(true);
    api(`/report-rows?token=${encodeURIComponent(token)}&list=${list}${params}&offset=${offset}&limit=${REPORT_PAGE}`)
      .then(page => setState({ key: forKey, items: [...before, ...page.items], total: page.total }))
      .catch(error => {
        if (/обновился/.test(error.message)) onStale();
      })
      .finally(() => setLoading(false));
  };
  // первая страница с сервера, если она не пришла с отчётом (другой фильтр или этап)
  const first = useEffectEvent(() => {
    if (!initial && token) load(0, key, []);
  });
  useEffect(() => first(), [key]);
  const current = state?.key === key ? state : initial ? { items: initial.items, total: initial.total } : null;
  const rows = current?.items || [],
    total = current?.total ?? 0;
  return {
    rows,
    total,
    loading: loading || (!current && !!token),
    more: () => {
      if (!loading && rows.length < total) load(rows.length, key, rows);
    },
  };
}

// today CRM: раздел «Отчёты» — два готовых дашборда: «Директору» (мало цифр, вопросы к совещанию)
// и «Руководителю продаж» (воронка, реакция, менеджеры, брошенные). Расчёт — server/reports.js.
const nf = new Intl.NumberFormat(intlLocale());
const money = v => (v == null ? '—' : formatMoney(v));
const dur = m =>
  m == null
    ? '—'
    : m < 60
      ? tr('{0} мин', { 0: m })
      : m < 1440
        ? tr('{0} ч', { 0: (Math.round(m / 6) / 10).toString().replace('.', ',') })
        : tr('{0} дн', { 0: (Math.round(m / 144) / 10).toString().replace('.', ',') });
const pc = v => (v == null ? '—' : `${String(v).replace('.', ',')}%`);
const pad = n => String(n).padStart(2, '0'),
  key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = n => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return key(d);
};
const REPORT_KEYS = ['day', 'ceo', 'rop', 'compare', 'control', 'journal'];
// вкладки, которые сервер отдаёт по отдельности: ответ /reports — только ключи своей вкладки
const SERVER_TABS = ['ceo', 'rop', 'control'];
const REPORT_DEFAULTS = { preset: 'month', owners: [], ctl: { no_task: true, overdue: true } };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// период: [ключ, подпись, с — дней назад, по — дней назад]
// условия отчёта из ссылки (?r=…): null — ссылки нет или она испорчена
function readReportLink() {
  try {
    const value = JSON.parse(new URLSearchParams(window.location.search).get('r') || 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
// ключ экрана отчёта для истории браузера: без текста поиска журнала (набор букв — не шаг)
function stepKeyOf({ tab, reports, journal, day }) {
  const j = journal && typeof journal === 'object' ? { ...journal, q: undefined } : null;
  return JSON.stringify({
    tab,
    reports: tab === 'journal' ? null : reports,
    j: tab === 'journal' ? j : null,
    day: tab === 'day' ? day || null : null,
  });
}
const presets = [
  ['today', tr('Сегодня'), 0, 0],
  ['yesterday', tr('Вчера'), 1, 1],
  ['week', tr('7 дней'), 7, 0],
  ['month', tr('30 дней'), 30, 0],
];
const monthName = m => {
  const [y, mm] = m.split('-');
  return (
    new Date(Number(y), Number(mm) - 1, 1).toLocaleDateString(intlLocale(), { month: 'short' }).replace('.', '') +
    (new Date().getFullYear() === Number(y) ? '' : ` ${y.slice(2)}`)
  );
};
const statusView = {
  good: [Done, tr('Хорошо')],
  warn: [Warning, tr('Присмотреться')],
  bad: [Cancel, tr('Проблема')],
  neutral: [Info, tr('Мало данных')],
  // цифра полная, сравнить не с чем — без плашки
  none: [null, ''],
};
const roleNames = {
  '': '—',
  first_touch: tr('Первое касание'),
  ping: tr('Пинг (напомнили)'),
  replied: tr('Лид ответил'),
  proposal: tr('КП'),
  meeting: tr('Встреча'),
};

// «Сохранить отчёт»: вкладка с текущим отбором уходит в «Мои отчёты» (подменю «Отчёты» в боковом меню)
function SaveReport({ api, disabled, defaultName, payload, onSaved, onError }) {
  const [open, setOpen] = useState(false),
    [name, setName] = useState(''),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState(false);
  const box = useRef(null);
  useDismiss(open, () => setOpen(false), box);
  useEffect(() => {
    if (!done) return undefined;
    const t = setTimeout(() => setDone(false), 2500);
    return () => clearTimeout(t);
  }, [done]);
  const save = async event => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await api('/me/reports', { method: 'POST', body: { name: name.trim(), ...payload() } });
      setOpen(false);
      setDone(true);
      onSaved();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rep-save" ref={box}>
      <button
        type="button"
        className="rep-btn btn"
        disabled={disabled}
        aria-expanded={open}
        onClick={() => {
          setName(defaultName);
          setOpen(v => !v);
        }}
      >
        {done ? <Done size="sm" /> : <Add size="sm" />}
        {done ? tr('Сохранено в «Мои отчёты»') : tr('Сохранить отчёт')}
      </button>
      {open && (
        <form className="rep-save-pop" onSubmit={save} aria-label={tr('Сохранить отчёт')}>
          <label>
            {tr('Как назвать отчёт?')}
            <input
              autoFocus
              value={name}
              maxLength={120}
              placeholder={tr('Как назвать отчёт?')}
              onFocus={e => e.target.select()}
              onChange={e => setName(e.target.value)}
            />
          </label>
          <p className="rep-muted">{tr('Отчёт с этими фильтрами появится в подменю «Отчёты» → «Мои отчёты».')}</p>
          <div className="rep-save-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
              {tr('Сохранить')}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
              {tr('Отмена')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function Bars({ rows, format = v => nf.format(v), label }) {
  const max = Math.max(1, ...rows.map(r => r.value));
  return (
    <div className="rep-bars" role="img" aria-label={label} data-chart>
      {rows.map(r => (
        <div className="rep-bar-col" key={r.key} data-chart-value={format(r.value)} data-chart-label={r.label}>
          <span className="rep-bar-val">{r.value ? format(r.value) : ''}</span>
          <i data-chart-bar="y" style={{ height: `${Math.max(r.value ? 4 : 0, (r.value / max) * 100)}%` }} />
          <small>{r.label}</small>
        </div>
      ))}
    </div>
  );
}

function CeoTab({ data, onDrill }) {
  const [copied, setCopied] = useState(false);
  const { cards, questions } = data.ceo;
  const copy = async () => {
    const text = questions.map((q, i) => `${i + 1}. ${q}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // буфер обмена закрыт браузером — показываем текст, его можно скопировать вручную
      window.prompt(tr('Вопросы руководителю продаж на совещание'), text);
    }
  };
  return (
    <div className="rep-ceo">
      <div className="rep-cards">
        {cards.map(c => {
          const [Icon, word] = statusView[c.status] || statusView.neutral;
          return (
            <article key={c.key} className={'rep-card ' + c.status}>
              <header>
                <h3>{c.title}</h3>
                {Icon && (
                  <span className="rep-status">
                    <Icon size="sm" />
                    {word}
                  </span>
                )}
              </header>
              <strong>
                {c.drill ? (
                  <Drill k={c.drill} onDrill={onDrill}>
                    {c.value}
                  </Drill>
                ) : (
                  c.value
                )}
              </strong>
              <p>{c.hint}</p>
            </article>
          );
        })}
      </div>
      <section className="rep-panel rep-questions">
        <header>
          <h2>{tr('Вопросы руководителю продаж на совещание')}</h2>
          {questions.length > 0 && (
            <button type="button" className="rep-btn btn" onClick={copy}>
              <Copy size="sm" />
              {copied ? tr('Скопировано') : tr('Скопировать')}
            </button>
          )}
        </header>
        {questions.length ? (
          <ol>
            {questions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ol>
        ) : (
          <p className="rep-muted">{tr('По выбранному периоду явных проблем не видно.')}</p>
        )}
      </section>
      <section className="rep-panel">
        <header>
          <h2>{data.outbound ? tr('Загружено в базу по месяцам') : tr('Новые лиды по месяцам')}</h2>
        </header>
        <Bars
          label={data.outbound ? tr('Загружено в базу по месяцам') : tr('Новые лиды по месяцам')}
          rows={data.by_month.map(m => ({ key: m.month, label: monthName(m.month), value: m.leads }))}
        />
      </section>
    </div>
  );
}

function Reaction({ title, r, note }) {
  const total = Math.max(1, r.leads);
  return (
    <div className="rep-reaction">
      <h3>{title}</h3>
      <div className="rep-big">
        <strong>{dur(r.median_min)}</strong>
        <span>
          {tr('у половины лидов быстрее · лидов:')} {r.leads}
        </span>
      </div>
      <div className="rep-dist" data-chart>
        {r.buckets.map(b => (
          <div
            key={b.label}
            className={b.label === 'нет касания' ? 'none' : ''}
            data-chart-value={nf.format(b.count)}
            data-chart-label={tr(b.label)}
          >
            <span>{tr(b.label)}</span>
            <i data-chart-bar style={{ width: `${(b.count / total) * 100}%` }} />
            <b>{b.count}</b>
          </div>
        ))}
      </div>
      {note && <p className="rep-muted">{note}</p>}
    </div>
  );
}

// сделки под причиной отказа: «N сделок ⌄» раскрывает список ссылок — название, менеджер,
// сумма, дата закрытия; по 20 строк, дальше «Ещё»
const dealWord = n => tn(n, 'сделка', 'сделки', 'сделок');
// сделки причины отказа: первая порция пришла с отчётом, остальные — страницами с сервера при прокрутке
function ReasonDeals({ reason, deals = [], total = deals.length, onDeal }) {
  const [open, setOpen] = useState(false);
  const page = useReportRows('reason', `&reason=${encodeURIComponent(reason)}`, { items: deals, total });
  if (!total) return null;
  return (
    <div className="rep-reason-deals">
      <button
        type="button"
        className="rep-reason-toggle btn btn-ghost btn-sm"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        {nf.format(total)} {dealWord(total)}
        <ChevronDown size="sm" className={open ? 'is-open' : ''} />
      </button>
      {open && (
        <>
          <ul>
            {page.rows.map(d => (
              <li key={d.id}>
                <DealLink id={d.id} className="rep-link btn btn-ghost" onOpen={onDeal}>
                  {d.name || `#${d.id}`}
                </DealLink>
                <span>{d.owner}</span>
                <span>{d.price ? money(d.price) : '—'}</span>
                <span>{d.lost_at ? new Date(d.lost_at).toLocaleDateString(intlLocale()) : ''}</span>
              </li>
            ))}
          </ul>
          <ListMore shown={page.rows.length} total={page.total} loading={page.loading} onMore={page.more} />
        </>
      )}
    </div>
  );
}

// сделки за цифрой отчёта: щелчок по цифре воронки или таблицы менеджеров открывает справа
// панель. Наверху закреплены название, число и кнопки «Открыть списком» и «Скопировать ссылку», ниже — список.
// Ссылка описывает запрос (отчёт, период, воронки, менеджеры, цифра), на сервере ничего не хранится.
const DRILL_PAGE = 50,
  OPEN_LIST_MAX = 1500; // больше — адрес запроса к списку сделок слишком длинный
// чей это ключ: «c.…» — сравнение менеджеров, «day.…» — «Мой день», остальное — общий отчёт
const drillPath = key =>
  key.startsWith('c.') ? '/reports/compare' : key.startsWith('day.') ? '/reports/day' : '/reports';
function DrillPanel({ api, query, drill, onClose, onDeal, onOpenDeals, onError, embed = false }) {
  const [result, setResult] = useState(null),
    [limit, setLimit] = useState(DRILL_PAGE),
    [copied, setCopied] = useState(false),
    ref = useRef(null);
  useDismiss(true, onClose, ref);
  const failed = useEffectEvent(error => onError(error));
  useEffect(() => {
    let live = true;
    setResult(null);
    setLimit(DRILL_PAGE);
    api(`${drillPath(drill)}?${query}&drill=${encodeURIComponent(drill)}`)
      .then(r => live && setResult(r))
      .catch(error => {
        failed(error);
        if (live) onClose();
      });
    return () => {
      live = false;
    };
  }, [api, query, drill, onClose]);
  const link = `${window.location.origin}${window.location.pathname}?${query}&drill=${encodeURIComponent(drill)}`;
  const deals = result?.deals || [];
  return (
    <>
      <div className="rep-drill-scrim" aria-hidden="true" />
      <aside className="rep-drill" ref={ref} role="dialog" aria-modal="true" aria-label={tr('Сделки за цифрой отчёта')}>
        <header>
          <div className="rep-drill-title">
            <b>{result ? result.title : tr('Загружаем…')}</b>
            {result && (
              <span>
                {nf.format(deals.length)} {dealWord(deals.length)}
              </span>
            )}
          </div>
          <button type="button" className="btn btn-icon btn-sm" aria-label={tr('Закрыть')} onClick={onClose}>
            <Close size="sm" />
          </button>
          {/* окно на промо-сайте (embed): ни списка сделок, ни ссылки на страницу окна — только сами сделки */}
          {!embed && (
            <div className="rep-drill-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!deals.length || deals.length > OPEN_LIST_MAX}
                title={deals.length > OPEN_LIST_MAX ? tr('Слишком много сделок для списка — сузьте период') : ''}
                onClick={() =>
                  onOpenDeals(
                    deals.map(d => d.id),
                    result.title,
                  )
                }
              >
                {tr('Открыть списком')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(link);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  } catch {
                    window.prompt(tr('Ссылка на этот список'), link);
                  }
                }}
              >
                <Copy size="sm" /> {copied ? tr('Скопировано') : tr('Скопировать ссылку')}
              </button>
            </div>
          )}
        </header>
        {result && !deals.length && <p className="rep-muted rep-pad">{tr('Сделок нет.')}</p>}
        {deals.length > 0 && (
          <ul className="rep-drill-list">
            {deals.slice(0, limit).map(d => (
              <li key={d.id}>
                <DealLink id={d.id} className="rep-link btn btn-ghost" onOpen={onDeal}>
                  {d.name || `#${d.id}`}
                </DealLink>
                <span>{d.price ? money(d.price) : '—'}</span>
                <small>
                  {d.stage} · {d.owner}
                </small>
              </li>
            ))}
          </ul>
        )}
        <ListMore
          shown={Math.min(limit, deals.length)}
          total={deals.length}
          onMore={() => setLimit(n => n + DRILL_PAGE)}
        />
      </aside>
    </>
  );
}
// цифра, по которой открывается список сделок
function Drill({ k, onDrill, children }) {
  if (!onDrill) return children;
  return (
    <button type="button" className="rep-drill-num" title={tr('Показать сделки')} onClick={() => onDrill(k)}>
      {children}
    </button>
  );
}

// что считать: по умолчанию — все сделки, «Только новые лиды» — путь лидов, созданных в периоде.
// Подсказки — по наведению и с клавиатуры
const SCOPES = [
  [
    'all',
    tr('Все сделки'),
    tr(
      'Всё, что произошло за выбранные дни во всех сделках, когда бы они ни были созданы: переходы по этапам, ответы клиентов, пинги, закрытые сделки. Так видна работа команды за период.',
    ),
  ],
  [
    'new',
    tr('Только новые лиды'),
    tr(
      'Только сделки, созданные в выбранные дни: сколько из них дошли до каждого этапа, ответили и закрылись успешно. Так видна конверсия воронки. Если за период новых лидов не было, в отчёте нули.',
    ),
  ],
];
function ScopeModes({ scope, onChange }) {
  return (
    <div className="rep-modes btn-group" role="group" aria-label={tr('Какие сделки считать')}>
      {SCOPES.map(([k, label, tip]) => (
        <span className="rep-mode" key={k}>
          <button
            type="button"
            className={'btn' + (scope === k ? ' btn-primary' : '')}
            aria-pressed={scope === k}
            aria-describedby={`scope-tip-${k}`}
            onClick={() => onChange(k)}
          >
            {label}
          </button>
          <span className="rep-mode-tip" role="tooltip" id={`scope-tip-${k}`}>
            {tip}
          </span>
        </span>
      ))}
    </div>
  );
}

function RopTab({ data, onDeal, onDrill }) {
  const all = data.scope === 'all';
  const abandoned = useReportRows('abandoned', '', { items: data.abandoned, total: data.abandoned_total });
  const t = data.total,
    m = data.managers;
  const best = (k, dir = 1) => {
    const v = m.map(x => x[k]).filter(x => x != null);
    return v.length > 1 ? (dir > 0 ? Math.max(...v) : Math.min(...v)) : null;
  };
  // цифры таблицы менеджеров, за которыми есть список сделок
  const drillOf = {
    worked: 'worked',
    leads: 'leads',
    replied_pct: 'replied',
    followup_pct: 'followup',
    won_period: 'won_period',
    won_pct: 'won',
    abandoned: 'abandoned',
  };
  const cell = (x, k, fmt, dir = 1) => {
    const b = best(k, dir);
    return (
      <td className={b != null && x[k] === b ? 'best' : ''}>
        {drillOf[k] && x[k] != null ? (
          <Drill k={`m.${x.id}.${drillOf[k]}`} onDrill={onDrill}>
            {fmt(x[k])}
          </Drill>
        ) : (
          fmt(x[k])
        )}
      </td>
    );
  };
  const reactionGet = (x, k) => x[k].median_min;
  const pipelines = [...new Set(data.funnel.map(f => f.pipeline_id))];
  return (
    <div className="rep-rop">
      <div className="rep-kpis">
        <div>
          <span>{data.outbound ? tr('Загружено в базу') : tr('Новых лидов')}</span>
          <b>
            <Drill k="m.all.leads" onDrill={onDrill}>
              {nf.format(t.leads)}
            </Drill>
          </b>
          <small>
            {data.outbound
              ? tr('первых касаний за период: {0}', { 0: nf.format(t.first_touches) })
              : `${String(t.leads_per_day).replace('.', ',')} ${tr('в рабочий день')}`}
          </small>
        </div>
        <div>
          <span>{tr('Успешных сделок')}</span>
          <b>
            <Drill k="m.all.won_period" onDrill={onDrill}>
              {nf.format(t.won_period)}
            </Drill>
          </b>
          <small>
            {tr('закрыто за период ·')} {money(t.revenue)}
          </small>
        </div>
        {/* «Сумма в работе» вместо «Успешно из закрытых»: бюджет открытых сделок на этапе КП
            и дальше, щелчок — сами сделки. У «Только новых лидов» — их конверсия в сделку */}
        {all ? (
          <div>
            <span>{tr('Сумма в работе')}</span>
            <b>
              <Drill k="m.all.late" onDrill={onDrill}>
                {money(t.late_sum)}
              </Drill>
            </b>
            <small>
              {!t.late_stages
                ? tr('нет этапов КП и встречи — разметьте их в «Настройке»')
                : t.late > t.late_priced
                  ? tr('{0} {1} на этапе КП и дальше · без бюджета {2}', {
                      0: nf.format(t.late),
                      1: dealWord(t.late),
                      2: nf.format(t.late - t.late_priced),
                    })
                  : tr('{0} {1} на этапе КП и дальше', { 0: nf.format(t.late), 1: dealWord(t.late) })}
            </small>
          </div>
        ) : (
          <div>
            <span>{tr('Из лидов периода в сделку')}</span>
            <b>{pc(t.won_pct)}</b>
            <small>{tr('закрыто всего {0} (проигрыш {1})', { 0: pc(t.closed_pct), 1: pc(t.lost_pct) })}</small>
          </div>
        )}
        <div>
          <span>{tr('Средний чек')}</span>
          <b>{money(t.avg_check)}</b>
          <small>{t.avg_check_count ? tr('по {0} сделкам', { 0: t.avg_check_count }) : tr('бюджет не заполнен')}</small>
        </div>
        <div>
          <span>{tr('Сделка длится')}</span>
          <b>
            {t.cycle_days_median == null ? '—' : tr('{0} дн', { 0: String(t.cycle_days_median).replace('.', ',') })}
          </b>
          <small>{tr('от лида до успеха, медиана')}</small>
        </div>
        <div>
          <span>{tr('Брошено сейчас')}</span>
          <b>
            <Drill k="m.all.abandoned" onDrill={onDrill}>
              {nf.format(t.abandoned)}
            </Drill>
          </b>
          <small>
            {pc(t.abandoned_pct)} {tr('открытых,')} {data.settings.abandon_days}
            {tr('+ дн без движения')}
          </small>
        </div>
      </div>

      <section className="rep-panel">
        <header>
          <h2>{tr('Воронка')}</h2>
          <p className="rep-muted">
            {all
              ? tr('Сколько сделок пришло на этап за период, когда бы они ни были созданы, и сколько на этапе сейчас')
              : tr(
                  'Сколько лидов периода дошли до этапа хотя бы раз и сколько из дошедших до прошлого шага прошли дальше',
                )}
          </p>
        </header>
        {pipelines.map(pid => {
          const rows = data.funnel.filter(f => f.pipeline_id === pid),
            top = Math.max(1, ...rows.map(r => r.reached));
          return (
            <div className="rep-funnel" key={pid} data-chart>
              {rows.map(f => (
                <div
                  key={f.stage_id}
                  className={'rep-fun-row ' + f.kind}
                  data-chart-value={nf.format(f.reached)}
                  data-chart-label={f.name}
                  data-chart-drill={`funnel.reached.${f.stage_id}`}
                >
                  <span className="rep-fun-name">
                    {f.name}
                    {f.role && <em>{roleNames[f.role]}</em>}
                  </span>
                  <div className="rep-fun-bar">
                    <i data-chart-bar style={{ width: `${(f.reached / top) * 100}%` }} />
                  </div>
                  <b>
                    <Drill k={`funnel.reached.${f.stage_id}`} onDrill={onDrill}>
                      {nf.format(f.reached)}
                    </Drill>
                  </b>
                  <span className="rep-fun-pct">{pc(f.reached_pct)}</span>
                  <span className="rep-fun-conv">{f.conversion != null ? `→ ${pc(f.conversion)}` : ''}</span>
                  <span className="rep-fun-now">
                    <Drill k={`funnel.now.${f.stage_id}`} onDrill={onDrill}>
                      {tr('сейчас')} {f.now}
                    </Drill>
                  </span>
                </div>
              ))}
            </div>
          );
        })}
      </section>

      {data.reaction_by_pipeline.map(rp => (
        <section className={rp.outbound ? 'rep-panel' : 'rep-panel rep-two'} key={rp.pipeline_id}>
          <header>
            <h2>
              {rp.outbound ? tr('Первое касание базы') : tr('Скорость ответа на новый лид')} · {rp.name}
            </h2>
            <p className="rep-muted">
              {rp.outbound
                ? tr('Сколько контакт ждёт первого сообщения после загрузки в базу')
                : tr('От прихода заявки до первого действия менеджера: звонок, сообщение, смена этапа')}
            </p>
          </header>
          {rp.outbound ? (
            // база: загружают пачкой и пишут днями, рабочие часы загрузки ничего не говорят — одна медиана, корзины в днях
            <Reaction title={tr('Все загруженные за период')} r={rp.all} />
          ) : (
            <>
              <Reaction
                title={tr('Пришёл в рабочее время ({0}–{1}, будни)', {
                  0: data.settings.work_start,
                  1: data.settings.work_end,
                })}
                r={rp.working}
              />
              <Reaction title={tr('Пришёл ночью или в выходные')} r={rp.off} />
            </>
          )}
        </section>
      ))}

      <section className="rep-panel">
        <header>
          <h2>{all ? tr('Работа за период') : tr('После первого касания')}</h2>
        </header>
        <div className="rep-kpis small">
          {all && (
            <div>
              <span>{tr('Сделок в работе')}</span>
              <b>
                <Drill k="m.all.worked" onDrill={onDrill}>
                  {nf.format(t.worked || 0)}
                </Drill>
              </b>
              <small>{tr('по ним что-то делали за период: этап, сообщение, задача, примечание')}</small>
            </div>
          )}
          <div>
            <span>{all ? tr('Клиент ответил') : tr('Лид ответил')}</span>
            <b>{pc(t.replied_pct)}</b>
            <small>
              {all
                ? tr('{0} из {1} сделок в работе', { 0: t.replied, 1: t.worked })
                : tr('{0} из {1} лидов, кому написали', { 0: t.replied, 1: t.touched })}
            </small>
          </div>
          <div>
            <span>{tr('Менеджер сам продолжил диалог')}</span>
            <b>{pc(t.followup_pct)}</b>
            <small>
              {all
                ? tr('{0} сделок, пока клиент молчал · сообщений и пингов: {1}', {
                    0: t.followup_deals,
                    1: t.followups,
                  })
                : tr('{0} лидов, пока лид молчал · сообщений и пингов: {1}', { 0: t.followup_deals, 1: t.followups })}
            </small>
          </div>
        </div>
      </section>

      <section className="rep-panel">
        <header>
          <h2>{tr('Менеджеры')}</h2>
          <p className="rep-muted">{tr('Лучшее значение в каждой колонке подсвечено')}</p>
        </header>
        <div className="rep-table-wrap">
          <table className="rep-table">
            <thead>
              <tr>
                <th>{tr('Менеджер')}</th>
                {all && <th title={tr('Сделки, по которым менеджер что-то делал за период')}>{tr('В работе')}</th>}
                <th title={data.outbound ? tr('Загружено в базу за период') : tr('Новых лидов за период')}>
                  {data.outbound ? tr('В базу') : tr('Лидов')}
                </th>
                <th>{tr('в день')}</th>
                <th>{tr('в неделю')}</th>
                <th>{tr('в месяц')}</th>
                {data.outbound ? (
                  <th title={tr('Медиана от загрузки в базу до первого сообщения')}>{tr('Касание')}</th>
                ) : (
                  <>
                    <th title={tr('Медиана реакции в рабочее время')}>{tr('Реакция')}</th>
                    <th title={tr('Медиана реакции ночью и в выходные')}>{tr('Ночью/вых.')}</th>
                  </>
                )}
                <th
                  title={
                    all
                      ? tr('Доля сделок в работе, где клиент ответил за период')
                      : tr('Доля лидов, ответивших после касания')
                  }
                >
                  {tr('Ответили')}
                </th>
                <th
                  title={
                    all
                      ? tr('Доля сделок в работе, где менеджер пинговал за период')
                      : tr('Сам продолжил диалог, пока лид молчал')
                  }
                >
                  {tr('Пингует')}
                </th>
                <th>{tr('Успешных')}</th>
                <th title={all ? tr('Успешные из закрытых за период') : tr('Из лидов периода в сделку')}>
                  {all ? tr('Успешно из закрытых') : tr('Конверсия')}
                </th>
                <th>{tr('Брошено')}</th>
                <th>{tr('Средний чек')}</th>
              </tr>
            </thead>
            <tbody>
              {m.map(x => (
                <tr key={x.id}>
                  <td className="rep-name">{x.name}</td>
                  {all && cell(x, 'worked', v => nf.format(v))}
                  {cell(x, 'leads', v => nf.format(v))}
                  <td>{String(x.leads_per_day).replace('.', ',')}</td>
                  <td>{String(x.leads_per_week).replace('.', ',')}</td>
                  <td>{String(x.leads_per_month).replace('.', ',')}</td>
                  {(data.outbound ? ['reaction_all'] : ['reaction_working', 'reaction_off']).map(k => {
                    const v = m.map(y => reactionGet(y, k)).filter(z => z != null),
                      b = v.length > 1 ? Math.min(...v) : null;
                    return (
                      <td key={k} className={b != null && reactionGet(x, k) === b ? 'best' : ''}>
                        {dur(reactionGet(x, k))}
                      </td>
                    );
                  })}
                  {cell(x, 'replied_pct', pc)}
                  {cell(x, 'followup_pct', pc)}
                  {cell(x, 'won_period', v => nf.format(v))}
                  {cell(x, 'won_pct', pc)}
                  {cell(x, 'abandoned', v => nf.format(v), -1)}
                  {cell(x, 'avg_check', money)}
                </tr>
              ))}
              {!m.length && (
                <tr>
                  <td colSpan={(all ? 14 : 13) - (data.outbound ? 1 : 0)} className="rep-muted">
                    {all ? tr('За период по сделкам не работали') : tr('Нет лидов за период')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rep-panel">
        <header>
          <h2>{tr('Причины отказа')}</h2>
          <p className="rep-muted">
            {tr('Сделки, закрытые как нереализованные за период:')} {nf.format(data.lost_reasons.total)}
            {data.lost_reasons.prev_total != null && (
              <>
                {' '}
                {tr('(прошлый такой же период —')} {nf.format(data.lost_reasons.prev_total)})
              </>
            )}
          </p>
        </header>
        {data.lost_reasons.items.length ? (
          <div className="rep-reasons">
            {data.lost_reasons.items.map(x => (
              <div className="rep-reason" key={x.reason}>
                <div className="rep-reason-head">
                  <b className={x.reason === 'Без причины' ? 'rep-reason-none' : ''}>{tr(x.reason)}</b>
                  <span>
                    {nf.format(x.count)} · {pc(x.share)}
                    {x.amount ? <> · {money(x.amount)}</> : null}
                  </span>
                </div>
                <div
                  className="rep-reason-bar"
                  data-chart
                  data-chart-value={`${nf.format(x.count)} · ${pc(x.share)}`}
                  data-chart-label={x.reason}
                >
                  <i data-chart-bar style={{ width: `${Math.max(x.count ? 2 : 0, x.share || 0)}%` }} />
                </div>
                <small>
                  {x.owners.map(o => `${o.name} — ${o.count}`).join(', ')}
                  {x.prev ? tr('{0}было {1}', { 0: x.owners.length ? ' · ' : '', 1: nf.format(x.prev) }) : ''}
                </small>
                <ReasonDeals reason={x.reason} deals={x.deals} total={x.deals_total} onDeal={onDeal} />
              </div>
            ))}
          </div>
        ) : (
          <p className="rep-muted">{tr('За период нереализованных сделок нет.')}</p>
        )}
      </section>
      <section className="rep-panel">
        <header>
          <h2>{tr('Брошенные лиды')}</h2>
          <p className="rep-muted">
            {tr('Открытые сделки без открытой задачи и без движения дольше')} {data.settings.abandon_days}{' '}
            {tr('дней — самые давние сверху')}
          </p>
        </header>
        {abandoned.total ? (
          <div className="rep-table-wrap">
            <table className="rep-table rep-abandoned">
              <thead>
                <tr>
                  <th>{tr('Сделка')}</th>
                  <th>{tr('Ответственный')}</th>
                  <th>{tr('Этап')}</th>
                  <th>{tr('Без движения')}</th>
                </tr>
              </thead>
              <tbody>
                {abandoned.rows.map(a => (
                  <tr key={a.id}>
                    <td>
                      <DealLink id={a.id} className="rep-link btn btn-ghost" onOpen={onDeal}>
                        {a.name}
                      </DealLink>
                    </td>
                    <td>{a.owner}</td>
                    <td>{a.stage}</td>
                    <td>
                      {a.idle_days} {tr('дн')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ListMore
              shown={abandoned.rows.length}
              total={abandoned.total}
              loading={abandoned.loading}
              onMore={abandoned.more}
            />
          </div>
        ) : (
          <p className="rep-muted">{tr('Брошенных лидов нет.')}</p>
        )}
      </section>

      <section className="rep-panel">
        <header>
          <h2>{data.outbound ? tr('Загружено в базу по месяцам') : tr('Новые лиды по месяцам')}</h2>
        </header>
        <Bars
          label={data.outbound ? tr('Загружено в базу по месяцам') : tr('Новые лиды по месяцам')}
          rows={data.by_month.map(x => ({ key: x.month, label: monthName(x.month), value: x.leads }))}
        />
      </section>

      <SourcesBlock data={data} onDrill={onDrill} />
      <StageTimesBlock data={data} onDeal={onDeal} onDrill={onDrill} />
      <CohortBlock data={data} onDrill={onDrill} />

      <details className="rep-panel rep-glossary">
        <summary>{tr('Как считаем')}</summary>
        <dl>
          <dt>{tr('Лид')}</dt>
          <dd>{tr('Новая сделка в выбранных воронках, созданная за период.')}</dd>
          <dt>{tr('Первое касание')}</dt>
          <dd>
            {tr(
              'Первое действие менеджера: перевод на этап «первое касание» или дальше, исходящий звонок или сообщение, выполненная задача, примечание.',
            )}
          </dd>
          <dt>{tr('Рабочее время')}</dt>
          <dd>
            {data.settings.work_start}–{data.settings.work_end} {tr('по Москве в будни, остальное — нерабочее.')}
          </dd>
          <dt>{tr('Брошенный лид')}</dt>
          <dd>
            {tr('Открытая сделка без открытой задачи, в которой')} {data.settings.abandon_days}
            {tr('+ дней не было смены этапа, записей и задач.')}
          </dd>
          <dt>{tr('Лид ответил')}</dt>
          <dd>{tr('Есть входящая запись или сделка дошла до этапа «лид ответил», КП, встречи или успеха.')}</dd>
          <dt>{tr('Менеджер сам продолжил диалог')}</dt>
          <dd>
            {tr(
              'После первого касания и до ответа лида есть исходящее сообщение, этап-пинг или выполненная задача «пинг».',
            )}
          </dd>
          <dt>{tr('Успешные сделки, чек, длительность')}</dt>
          <dd>{tr('По сделкам, закрытым успешно в выбранный период; чек — средний бюджет таких сделок.')}</dd>
          <dt>{tr('Медиана')}</dt>
          <dd>{tr('Половина значений меньше, половина больше: один долгий случай не искажает картину.')}</dd>
          <dt>{tr('Источник')}</dt>
          <dd>
            {tr('Поле «Источник» у сделок, созданных за период. «Успешных» — сколько из них уже закрыты успешно.')}
          </dd>
          <dt>{tr('Время на этапе')}</dt>
          <dd>
            {tr(
              '«Обычно стоят» — медиана по сделкам, которые ушли с этапа за период. «Стоят сейчас» — медиана по открытым сделкам, которые сейчас на этапе.',
            )}
          </dd>
          <dt>{tr('Недели первого касания')}</dt>
          <dd>
            {tr(
              'Сделки, которым впервые написали на этой неделе, и куда они дошли к сегодняшнему дню. Если в периоде меньше четырёх недель, показываем последние восемь.',
            )}
          </dd>
        </dl>
      </details>
    </div>
  );
}

// ── новые блоки «Руководителю продаж»: источники, время на этапе, недели первого касания ──
const dayNum = v => (v == null ? '—' : tr('{0} дн', { 0: String(v).replace('.', ',') }));
function SourcesBlock({ data, onDrill }) {
  const list = data.sources || [];
  // источник не заполнен ни у одной сделки — блок из одной строки «Не указан» ничего не говорит
  if (!list.length || list.every(x => x.source === '—')) return null;
  const cell = (x, k) =>
    x[k] ? (
      <Drill k={`src.${x.i}.${k}`} onDrill={onDrill}>
        {nf.format(x[k])}
      </Drill>
    ) : (
      '—'
    );
  return (
    <section className="rep-panel">
      <header>
        <h2>{tr('Источники лидов')}</h2>
        <p className="rep-muted">{tr('Откуда пришли новые сделки периода и сколько из них закрылись успешно')}</p>
      </header>
      <div className="rep-table-wrap">
        <table className="rep-table rep-num-table">
          <thead>
            <tr>
              <th>{tr('Источник')}</th>
              <th>{tr('Новых лидов')}</th>
              <th>{tr('Ответили')}</th>
              <th>{tr('Успешных')}</th>
              <th>{tr('Конверсия')}</th>
              <th>{tr('Выручка')}</th>
            </tr>
          </thead>
          <tbody>
            {list.map(x => (
              <tr key={x.i}>
                <td>{x.source === '—' ? tr('Не указан') : x.source}</td>
                <td>{cell(x, 'leads')}</td>
                <td>{cell(x, 'replied')}</td>
                <td>{cell(x, 'won')}</td>
                <td>{x.won_pct == null ? '—' : pc(x.won_pct)}</td>
                <td>{x.revenue ? money(x.revenue) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
function StageTimesBlock({ data, onDeal, onDrill }) {
  const list = data.stage_times || [];
  if (!list.length) return null;
  const many = new Set(list.map(x => x.pipeline_id)).size > 1;
  return (
    <section className="rep-panel">
      <header>
        <h2>{tr('Время на этапе')}</h2>
        <p className="rep-muted">{tr('Сколько сделки стоят на каждом этапе и кто застрял дольше всех')}</p>
      </header>
      <div className="rep-table-wrap">
        <table className="rep-table rep-num-table rep-stage-times">
          <thead>
            <tr>
              <th>{tr('Этап')}</th>
              <th>{tr('Сейчас на этапе')}</th>
              <th>{tr('Стоят сейчас')}</th>
              <th>{tr('Ушли за период')}</th>
              <th>{tr('Обычно стоят')}</th>
              <th>{tr('Дольше всех')}</th>
            </tr>
          </thead>
          <tbody>
            {list.map((x, i) => (
              <tr key={x.id}>
                <td>
                  {many && (i === 0 || list[i - 1].pipeline_id !== x.pipeline_id) && (
                    <small className="rep-muted">{data.pipeline_names?.[x.pipeline_id]}</small>
                  )}
                  {x.name}
                </td>
                <td>
                  {x.now ? (
                    <Drill k={`st.${x.id}.now`} onDrill={onDrill}>
                      {nf.format(x.now)}
                    </Drill>
                  ) : (
                    '—'
                  )}
                </td>
                <td>{dayNum(x.now_median_days)}</td>
                <td>
                  {x.passed ? (
                    <Drill k={`st.${x.id}.passed`} onDrill={onDrill}>
                      {nf.format(x.passed)}
                    </Drill>
                  ) : (
                    '—'
                  )}
                </td>
                <td>{dayNum(x.median_days)}</td>
                <td className="rep-stuck">
                  {x.stuck.slice(0, 3).map(d => (
                    <DealLink key={d.id} id={d.id} className="rep-link btn btn-ghost" onOpen={onDeal}>
                      {d.name} <small>· {dayNum(d.days)}</small>
                    </DealLink>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
const COHORT_STEPS = [
  ['touched', 'Первое касание'],
  ['replied', 'Ответили'],
  ['proposal', 'КП'],
  ['meeting', 'Встреча'],
  ['won', 'Успех'],
];
function CohortBlock({ data, onDrill }) {
  const weeks = data.cohort_weeks || [];
  if (!weeks.some(w => w.touched)) return null;
  const label = week => {
    const a = new Date(week + 'T12:00:00Z'),
      b = new Date(a.getTime() + 6 * 86400000),
      f = d => d.toLocaleDateString(intlLocale(), { day: 'numeric', month: 'short' });
    return `${f(a)} – ${f(b)}`;
  };
  return (
    <section className="rep-panel">
      <header>
        <h2>{tr('Недели первого касания')}</h2>
        <p className="rep-muted">{tr('Кому впервые написали на неделе и куда они дошли к сегодняшнему дню')}</p>
      </header>
      <div className="rep-table-wrap">
        <table className="rep-table rep-num-table">
          <thead>
            <tr>
              <th>{tr('Неделя')}</th>
              {COHORT_STEPS.map(([k, n]) => (
                <th key={k}>{tr(n)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...weeks].reverse().map(w => (
              <tr key={w.week}>
                <td>{label(w.week)}</td>
                {COHORT_STEPS.map(([k]) => (
                  <td key={k}>
                    {w[k] ? (
                      <Drill k={`coh.${w.week}.${k}`} onDrill={onDrill}>
                        {nf.format(w[k])}
                      </Drill>
                    ) : (
                      '—'
                    )}
                    {k !== 'touched' && w.touched > 0 && w[k] > 0 && (
                      <small className="rep-muted"> · {pc(Math.round((w[k] / w.touched) * 1000) / 10)}</small>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const groupNames = {
  activity: ['Активность', 'Что менеджер сделал сам за период'],
  result: ['Результат по этапам', 'Куда дошли сделки менеджера за период и сколько из его первых касаний дошли дальше'],
  discipline: ['Дисциплина', 'Задачи, скорость и порядок в сделках; «сейчас» — срез на сегодня'],
};
const fmtCompare = (m, v) =>
  v == null ? '—' : m.fmt === 'pct' ? pc(v) : m.fmt === 'money' ? money(v) : m.fmt === 'min' ? dur(v) : nf.format(v);
function CompareTab({ data, onDrill }) {
  const ms = data.managers,
    wd = data.period.working_days;
  if (!ms.length)
    return (
      <p className="rep-muted rep-pad">
        {tr('За период у менеджеров нет ни сделок, ни действий в выбранных воронках.')}
      </p>
    );
  const groups = [...new Set(data.metrics.map(m => m.group))];
  const best = m => {
    if (!m.better || ms.length < 2) return null;
    const v = ms.map(x => x.values[m.key].v).filter(x => x != null);
    if (v.length < 2 || Math.min(...v) === Math.max(...v)) return null;
    return m.better > 0 ? Math.max(...v) : Math.min(...v);
  };
  const sub = (m, x) => {
    const val = x.values[m.key],
      parts = [];
    if (m.per_day && val.v)
      parts.push(tr('{0} в день', { 0: String(Math.round((val.v / wd) * 10) / 10).replace('.', ',') }));
    if (m.fmt === 'pct' && m.key !== 'on_time_pct' && val.v != null)
      parts.push(tr('из {0}', { 0: nf.format(x.cohort) }));
    if (m.key === 'on_time_pct' && val.v != null) parts.push(tr('из {0}', { 0: nf.format(x.due_closed) }));
    if (m.now) parts.push(tr('сейчас'));
    else if (val.prev != null) parts.push(tr('было {0}', { 0: fmtCompare(m, val.prev) }));
    return parts.join(' · ');
  };
  return (
    <div className="rep-compare">
      <p className="rep-muted">
        {tr('Лучшее значение в строке подсвечено. «Было» — прошлый такой же период. Рабочих дней в периоде:')} {wd}.
      </p>
      {groups.map(g => {
        const list = data.metrics.filter(m => m.group === g);
        return (
          <section className="rep-panel" key={g}>
            <header>
              <h2>{tr(groupNames[g][0])}</h2>
              <p className="rep-muted">{tr(groupNames[g][1])}</p>
            </header>
            <div className="rep-table-wrap">
              <table className="rep-table rep-cmp">
                <thead>
                  <tr>
                    <th>{tr('Показатель')}</th>
                    {ms.map(x => (
                      <th key={x.id}>{x.name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {list.map(m => {
                    const b = best(m),
                      max = Math.max(0, ...ms.map(x => x.values[m.key].v || 0));
                    return (
                      <tr key={m.key}>
                        <td className="rep-cmp-name">
                          <b>{tr(m.title)}</b>
                          <small>{tr(m.hint)}</small>
                        </td>
                        {ms.map(x => {
                          const v = x.values[m.key].v,
                            bar = m.fmt !== 'min' && max > 0 && v != null;
                          return (
                            <td key={x.id} className={b != null && v === b ? 'best' : ''}>
                              <b className="rep-cmp-val">
                                {v ? (
                                  <Drill k={`c.${x.id}.${m.key}`} onDrill={onDrill}>
                                    {fmtCompare(m, v)}
                                  </Drill>
                                ) : (
                                  fmtCompare(m, v)
                                )}
                              </b>
                              {bar && (
                                <span className="rep-cmp-bar" data-chart data-chart-value={fmtCompare(m, v)}>
                                  <i data-chart-bar style={{ width: `${Math.max(v ? 3 : 0, (v / max) * 100)}%` }} />
                                </span>
                              )}
                              <small>{sub(m, x)}</small>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
      <details className="rep-panel rep-glossary">
        <summary>{tr('Как считаем')}</summary>
        <dl>
          <dt>{tr('Чьё действие')}</dt>
          <dd>
            {tr(
              'Звонки, сообщения, переводы по этапам и пинги засчитываются тому, кто их сделал. У записей, перенесённых из прежней CRM, автора нет — они засчитываются ответственному за сделку. Задачи — ответственному за задачу.',
            )}
          </dd>
          <dt>{tr('Первое касание')}</dt>
          <dd>
            {tr(
              'Первое действие по сделке: этап «первое касание» или дальше, исходящий звонок или сообщение, выполненная задача, примечание. Засчитывается ответственному за сделку.',
            )}
          </dd>
          <dt>{tr('Пинг')}</dt>
          <dd>
            {tr('Перевод на этап-пинг или выполненная задача «пинг». В одной сделке за день считается один пинг.')}
          </dd>
          <dt>{tr('Дошли до КП, встречи')}</dt>
          <dd>
            {tr(
              'Сделка впервые попала на этот этап или дальше по воронке, либо выполнена задача «КП» или «Встреча». Этапы задаются в «Настройке».',
            )}
          </dd>
          <dt>{tr('Касание → ответ, КП, встреча, успех')}</dt>
          <dd>
            {tr(
              'Берём сделки менеджера с первым касанием в периоде и смотрим, куда они дошли к сегодняшнему дню. В коротком периоде сделки ещё не успели дойти до конца.',
            )}
          </dd>
          <dt>{tr('Задачи вовремя')}</dt>
          <dd>{tr('Из задач со сроком, закрытых за период, — закрытые не позже срока.')}</dd>
          <dt>{tr('Брошено')}</dt>
          <dd>
            {tr('Открытая сделка без открытой задачи, в которой')} {data.settings.abandon_days}
            {tr('+ дней не было смены этапа, записей и задач.')}
          </dd>
        </dl>
      </details>
    </div>
  );
}

function ControlTab({ data, onDeal, onDrill, ctl }) {
  const [stage, setStage] = useState('');
  // фильтры и этапы считает сервер (control_facets), строки — страницами
  const mode = ctl.no_task && ctl.overdue ? 'both' : ctl.no_task ? 'no_task' : ctl.overdue ? 'overdue' : '';
  const facets = data.control_facets || {},
    total = facets[mode]?.total || 0,
    stages = facets[mode]?.stages || [],
    anyControl = (facets.both?.total || 0) > 0;
  // выбранный этап пропал из списка (сменили фильтр) — показываем все
  const stageIds = stages.map(st => String(st.id)).join(',');
  useEffect(() => {
    if (stage && !stageIds.split(',').includes(stage)) setStage('');
  }, [stage, stageIds]);
  // первая порция с отчётом — при обоих фильтрах и всех этапах; иначе с сервера
  const page = useReportRows(
    'control',
    `&mode=${mode || 'both'}${stage ? `&stage=${stage}` : ''}`,
    mode === 'both' && !stage ? { items: data.control, total } : null,
  );
  const tone = d => (d >= 14 ? 'bad' : d >= 7 ? 'warn' : '');
  const days = d => (d === 0 ? tr('сегодня') : tr('{0} дн', { 0: d }));
  const what = [
    ctl.no_task && tr('после касания нет ни одной открытой задачи'),
    ctl.overdue && tr('есть просроченная задача'),
  ]
    .filter(Boolean)
    .join(tr(' или '));
  if (!ctl.no_task && !ctl.overdue)
    return <p className="rep-muted rep-pad">{tr('Включите «Без задач» или «Просрочено» — кнопки над отчётом.')}</p>;
  const people = data.control_people || [];
  // доля проблемных: от всех открытых сделок отчёта и от открытых на этапе
  const openBy = data.control_open || {};
  const openAll = Object.values(openBy).reduce((sum, n) => sum + n, 0);
  const share = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);
  return (
    <div className="rep-control">
      {people.length > 0 && (
        <section className="rep-panel">
          <header>
            <h2>{tr('По людям сейчас')}</h2>
            <p className="rep-muted">{tr('Открытые сделки каждого менеджера. Щелчок по цифре — сами сделки.')}</p>
          </header>
          <div className="rep-table-wrap">
            <table className="rep-table rep-num-table">
              <thead>
                <tr>
                  <th>{tr('Менеджер')}</th>
                  <th>{tr('Просрочена задача')}</th>
                  <th>{tr('Без задачи после касания')}</th>
                  <th>{tr('Брошено')}</th>
                  <th>{tr('Открытых сделок')}</th>
                </tr>
              </thead>
              <tbody>
                {people.map(p => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    {['overdue', 'no_task', 'abandoned', 'open'].map(k => (
                      <td key={k} className={k !== 'open' && p[k] ? (k === 'overdue' ? 'bad' : 'warn') : ''}>
                        {p[k] ? (
                          <Drill k={`ctl.${p.id}.${k}`} onDrill={onDrill}>
                            {nf.format(p[k])}
                          </Drill>
                        ) : (
                          '—'
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <section className="rep-panel">
        <header>
          <h2>
            {tr('Сделки на контроле:')} {total}
            {openAll > 0 && (
              <span className="rep-control-share">
                {tr('из {0} открытых · {1} %', { 0: nf.format(openAll), 1: share(total, openAll) })}
              </span>
            )}
          </h2>
          <p className="rep-control-why">
            {tr(
              'У каждой сделки в работе должен быть следующий шаг с датой. Разберите эти сделки на планёрке: поставьте задачу или закройте сделку.',
            )}
          </p>
          <p className="rep-muted">
            {tr('Открытые сделки, где')} {what}
            {tr('. Сверху те, где проблема дольше всех: без задачи — дни без движения, просрочено — дни просрочки.')}
          </p>
        </header>
        {stages.length > 0 && (
          <div className="rep-chips">
            <button type="button" className={stage === '' ? 'active' : ''} onClick={() => setStage('')}>
              {tr('Все этапы')} <b>{total}</b>
              {openAll > 0 && <small>{tr('из {0}', { 0: nf.format(openAll) })}</small>}
            </button>
            {stages.map(st => (
              <button
                type="button"
                key={st.id}
                className={stage === String(st.id) ? 'active' : ''}
                onClick={() => setStage(String(st.id))}
              >
                {st.name} <b>{st.count}</b>
                {openBy[st.id] > 0 && <small>{tr('из {0}', { 0: nf.format(openBy[st.id]) })}</small>}
              </button>
            ))}
          </div>
        )}
        {page.total ? (
          <div className="rep-table-wrap">
            <table className="rep-table">
              <thead>
                <tr>
                  <th>{tr('Сделка')}</th>
                  <th>{tr('Этап')}</th>
                  <th>{tr('Что не так')}</th>
                  <th>{tr('Без движения')}</th>
                  <th>{tr('Первое касание')}</th>
                  <th>{tr('Ответственный')}</th>
                </tr>
              </thead>
              <tbody>
                {page.rows.map(c => (
                  <tr key={c.id}>
                    <td>
                      <DealLink id={c.id} className="rep-link btn btn-ghost" onOpen={onDeal}>
                        {c.name}
                      </DealLink>
                    </td>
                    <td>{c.stage}</td>
                    <td>
                      {c.overdue_count > 0 ? (
                        <span
                          className="rep-tag bad"
                          title={tr('Срок был {0}', {
                            0: new Date(c.overdue_due).toLocaleString(intlLocale(), {
                              day: 'numeric',
                              month: 'long',
                              hour: '2-digit',
                              minute: '2-digit',
                            }),
                          })}
                        >
                          {tr('Просрочено')}{' '}
                          {c.overdue_days === 0 ? tr('сегодня') : tr('на {0} дн', { 0: c.overdue_days })} ·{' '}
                          {/* тип задачи в базе по-русски (src/task-types.js) */}
                          {tr(c.overdue_type)}
                          {c.overdue_count > 1 ? tr(' и ещё {0}', { 0: c.overdue_count - 1 }) : ''}
                        </span>
                      ) : (
                        <span className="rep-tag warn">{tr('Нет задачи')}</span>
                      )}
                    </td>
                    <td className={tone(c.idle_days)}>{days(c.idle_days)}</td>
                    <td>{c.first_touch ? new Date(c.first_touch).toLocaleDateString(intlLocale()) : '—'}</td>
                    <td>{c.owner}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ListMore shown={page.rows.length} total={page.total} loading={page.loading} onMore={page.more} />
          </div>
        ) : (
          <p className="rep-muted">
            {page.loading
              ? tr('Загружаем…')
              : anyControl
                ? tr('По выбранным кнопкам сделок нет.')
                : tr('Таких сделок нет — у каждой сделки после касания есть задача, просроченных нет.')}
          </p>
        )}
      </section>
    </div>
  );
}

function SettingsDrawer({ api, pipelines, pipelineId, onClose, onSaved, onError }) {
  const [pid, setPid] = useState(pipelineId),
    [data, setData] = useState(null),
    [busy, setBusy] = useState(false);
  const reportError = useEffectEvent(error => onError(error));
  useEffect(() => {
    api('/reports/settings?pipeline_id=' + pid)
      .then(setData)
      .catch(error => reportError(error));
  }, [api, pid]);
  if (!data) return null;
  const s = data.settings,
    set = (k, v) => setData(d => ({ ...d, settings: { ...d.settings, [k]: v } }));
  const days = [
    [1, tr('Пн')],
    [2, tr('Вт')],
    [3, tr('Ср')],
    [4, tr('Чт')],
    [5, tr('Пт')],
    [6, tr('Сб')],
    [0, tr('Вс')],
  ];
  const save = async e => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/reports/settings', {
        method: 'PUT',
        body: { ...s, abandon_days: Number(s.abandon_days), pipeline_id: pid, roles: data.roles },
      });
      onSaved();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="rep-drawer-bg"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="rep-drawer" onSubmit={save}>
        <header>
          <h2>{tr('Настройка отчётов')}</h2>
          <button type="button" onClick={onClose} aria-label={tr('Закрыть')}>
            <Close size="md" />
          </button>
        </header>
        <h3>{tr('Рабочее время')}</h3>
        <div className="rep-days">
          {days.map(([d, n]) => (
            <label key={d}>
              <input
                type="checkbox"
                className="check"
                checked={s.work_days.includes(d)}
                onChange={e =>
                  set('work_days', e.target.checked ? [...s.work_days, d] : s.work_days.filter(x => x !== d))
                }
              />
              {n}
            </label>
          ))}
        </div>
        <div className="rep-row">
          {tr('с')}
          <TimeField
            value={s.work_start}
            step={30}
            ariaLabel={tr('Рабочий день с')}
            required
            onChange={value => set('work_start', value)}
          />
          {tr('до')}
          <TimeField
            value={s.work_end}
            min={s.work_start}
            step={30}
            ariaLabel={tr('Рабочий день до')}
            required
            onChange={value => set('work_end', value)}
          />
          {tr('по Москве')}
        </div>
        <h3>{tr('Брошенный лид')}</h3>
        <p className="rep-muted">
          {tr(
            'Открытая сделка без открытой задачи, в которой столько дней не менялся этап и ничего не происходило. Порог один для всех отчётов.',
          )}
        </p>
        <div className="rep-row">
          {tr('без движения')}
          <input
            className="field"
            type="number"
            min={1}
            max={90}
            value={s.abandon_days}
            onChange={e => set('abandon_days', e.target.value)}
          />
          {tr('дней')}
        </div>
        {data.users.length > 0 && (
          <>
            <h3>{tr('Служебные учётки')}</h3>
            <p className="rep-muted">
              {tr(
                'Загрузчики и учётка Claude: их действия в отчётах не считаются работой менеджера. Действия сотрудника через его личный ключ MCP или API считаются его работой.',
              )}
            </p>
            <div className="rep-days">
              {data.users.map(u => (
                <label key={u.id}>
                  <input
                    type="checkbox"
                    className="check"
                    checked={s.service_users.includes(u.id)}
                    onChange={e =>
                      set(
                        'service_users',
                        e.target.checked ? [...s.service_users, u.id] : s.service_users.filter(x => x !== u.id),
                      )
                    }
                  />
                  {u.name}
                </label>
              ))}
            </div>
          </>
        )}
        <h3>{tr('Ключевые этапы воронки')}</h3>
        <p className="rep-muted">
          {tr('По ним считаются первое касание, пинги и ответы лидов.')}
          {!data.stored && tr(' Сейчас роли угаданы по названиям — проверьте и сохраните.')}
        </p>
        <label className="rep-col">
          {tr('Воронка')}
          <Select className="field" value={pid} onChange={e => setPid(Number(e.target.value))}>
            {pipelines.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </label>
        <div className="rep-roles">
          {data.stages
            .filter(st => st.kind === 'active')
            .map(st => (
              <label key={st.id}>
                <span>{st.name}</span>
                <Select
                  className="field"
                  value={data.roles[st.id] || ''}
                  onChange={e => setData(d => ({ ...d, roles: { ...d.roles, [st.id]: e.target.value } }))}
                >
                  {Object.entries(roleNames).map(([k, n]) => (
                    <option key={k} value={k}>
                      {n}
                    </option>
                  ))}
                </Select>
              </label>
            ))}
        </div>
        <footer>
          <button type="button" className="btn" onClick={onClose}>
            {tr('Отмена')}
          </button>
          <button className="btn btn-primary" disabled={busy}>
            {tr('Сохранить')}
          </button>
        </footer>
      </form>
    </div>
  );
}

export default function Reports({
  api,
  pipelines,
  pipelineGroups = [],
  pipelineFavorites = [],
  pipeline,
  users,
  auth,
  onDeal,
  onEntity,
  onOpenDeals,
  onError,
  onMenu,
  onOpenInbox,
  onQuickDeal,
  quickDealId,
  revision,
  onTab,
  tabRequest,
  // окно отчётов на промо-сайте (src/EmbedReports.jsx, демо): без меню, сохранения, настройки, своих фильтров
  // на сервере и шагов истории — история рамки общая со страницей сайта, «Назад» уводил бы окно, а не сайт
  embed = false,
}) {
  // адрес отчёта с экрана (linkText, stepKey ниже) — для панели сделок; shown — экран, записанный в историю
  // settling — экран, к которому идёт отчёт после «Назад»: промежуточные кадры по дороге к нему не шаги истории
  const linkRef = useRef({ text: '', step: '' }),
    shown = useRef(''),
    settling = useRef(null),
    stepNext = useRef(false);
  // панель сделок за цифрой: из щелчка или из ссылки (?drill=… вместе с параметрами отчёта)
  const [drill, setDrill] = useState(() => {
    const p = new URLSearchParams(window.location.search),
      key = p.get('drill');
    if (!key) return null;
    p.delete('drill');
    return { key, query: p.toString() };
  });
  // плашка графика с цифрой — ссылка на тот же список (src/chart-motion.js шлёт chart-drill)
  // панель сделок открыта — шаг истории: «Назад» её закрывает, адрес — ссылка на неё
  const showDrill = next => {
    setDrill(next);
    if (embed) return;
    // условия — с экрана, а не из адреса: адрес мог ещё не догнать последний щелчок
    const p = new URLSearchParams(next.query);
    p.set('r', linkRef.current.text);
    p.set('drill', next.key);
    shown.current = linkRef.current.step;
    window.history.pushState({ drill: true }, '', window.location.pathname + '?' + p.toString());
  };
  const openDrillFromChart = useEffectEvent(event => showDrill({ key: event.detail, query: q }));
  useEffect(() => {
    const listen = event => openDrillFromChart(event);
    window.addEventListener('chart-drill', listen);
    return () => window.removeEventListener('chart-drill', listen);
  }, []);
  const closeDrill = useCallback(() => {
    if (embed) return setDrill(null);
    // панель открыта щелчком — закрыть её значит шаг назад
    if (window.history.state?.drill) return window.history.back();
    setDrill(null);
    if (window.location.search.includes('drill=')) {
      // убираем только панель сделок: условия отчёта (r=) остаются в адресе
      const p = new URLSearchParams(window.location.search);
      p.delete('drill');
      const rest = p.toString();
      window.history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : ''));
    }
  }, [embed]);
  const [chosenTab, setTab] = useState(() => tabRequest?.tab || storedReportTab());
  // показываем и запрашиваем только доступную вкладку: выбранная без права (из настроек, «Моих отчётов», ссылки)
  // сразу заменяется первой доступной, без запроса и отказа; без вкладок — null
  const tab = effectiveReportTab(auth, chosenTab);
  // главное меню подсвечивает «today», пока открыт «Мой день»
  useEffect(() => {
    onTab?.(tab);
  }, [onTab, tab]);
  // «Мой день»: свой вид, сотрудник и период (DayTab, initial / onState); новый сохранённый — новый DayTab.
  // dayNow — что на экране сейчас: идёт в адрес (ссылка открывает тот же день того же сотрудника) и в «Сохранить отчёт»
  const [daySaved, setDaySaved] = useState({ state: null, n: 0 }),
    [dayNow, setDayNow] = useState(null);
  // вкладку выбрали в подменю «Отчёты» бокового меню, пока отчёты открыты
  useEffect(() => {
    if (tabRequest?.tab) setTab(tabRequest.tab);
    // «today» в меню — свой день на сегодня, даже если до этого открывали сохранённый «Мой день» сотрудника
    if (tabRequest?.tab === 'day' && !tabRequest.filters) setDaySaved(v => ({ state: null, n: v.n + 1 }));
  }, [tabRequest]);
  const [sel, setSel] = useState(pipeline ? [String(pipeline)] : []),
    [preset, setPreset] = useState('month'),
    [from, setFrom] = useState(daysAgo(30)),
    [to, setTo] = useState(key(new Date()));
  const [owners, setOwners] = useState([]),
    [data, setData] = useState(null),
    [loading, setLoading] = useState(false),
    [settingsOpen, setSettingsOpen] = useState(false),
    [rev, setRev] = useState(0);
  useEffect(() => {
    if (tab && !embed) writeLocal(REPORT_TAB_KEY, tab);
  }, [tab, embed]);
  // «Контроль менеджера»: две кнопки-фильтра, включаются вместе или по одной
  const [ctl, setCtl] = useState({ no_task: true, overdue: true }),
    [scope, setScope] = useState('all');
  // фильтры запоминаются у пользователя на сервере: вернулся в отчёт — те же галочки.
  // «Журнал действий» хранит свой отбор отдельно; journalKey пересоздаёт его с новым отбором из «Моих отчётов»
  const [journal, setJournal] = useState(null),
    [journalKey, setJournalKey] = useState(0),
    [loaded, setLoaded] = useState(false);
  const applyFilters = f => {
    const v = { ...REPORT_DEFAULTS, ...f };
    const known = new Set(pipelines.map(p => String(p.id)));
    if (Array.isArray(v.pipelines)) setSel(v.pipelines.filter(id => id === '∅' || known.has(String(id))));
    const knownPreset = presets.find(([k]) => k === v.preset);
    if (v.preset === 'custom' && DAY_RE.test(v.from || '') && DAY_RE.test(v.to || '')) {
      setPreset('custom');
      setFrom(v.from);
      setTo(v.to);
    } else {
      // прежние «90 дней» и «Полгода» превращаются в «30 дней»
      const [k, , back, end] = knownPreset || presets.find(([x]) => x === 'month');
      setPreset(k);
      setFrom(daysAgo(back));
      setTo(daysAgo(end));
    }
    setOwners(Array.isArray(v.owners) ? v.owners.map(String) : []);
    setCtl({ ...REPORT_DEFAULTS.ctl, ...v.ctl });
    setScope(v.scope === 'new' ? 'new' : 'all');
  };
  const openSaved = request => {
    if (!request?.filters) return;
    if (request.tab === 'day') {
      applyFilters(request.filters);
      setDaySaved(v => ({ state: request.filters.day || null, n: v.n + 1 }));
    } else if (request.tab === 'journal') {
      setJournal(request.filters);
      setJournalKey(k => k + 1);
    } else applyFilters(request.filters);
  };
  const latestRequest = useRef(tabRequest);
  latestRequest.current = tabRequest;
  const prefsLoaded = useEffectEvent(state => {
    if (state) {
      if (!latestRequest.current?.tab && REPORT_KEYS.includes(state.tab)) setTab(state.tab);
      if (state.reports) applyFilters(state.reports);
      if (state.journal) setJournal(state.journal);
    }
    // ссылка с условиями отчёта важнее своих настроек
    const shared = readReportLink();
    if (shared) {
      if (REPORT_KEYS.includes(shared.tab)) setTab(shared.tab);
      if (shared.reports) applyFilters(shared.reports);
      if (shared.tab === 'day' && shared.day && typeof shared.day === 'object')
        setDaySaved(v => ({ state: shared.day, n: v.n + 1 }));
      if (shared.journal) {
        setJournal(shared.journal);
        setJournalKey(k => k + 1);
      }
    }
    openSaved(latestRequest.current);
    setLoaded(true);
  });
  useEffect(() => {
    // окно на сайте всегда начинается одинаково: вкладка из адреса окна, отбор по умолчанию
    if (embed) return void prefsLoaded(null);
    let live = true;
    api('/me/report-prefs')
      .then(r => live && prefsLoaded(r.state))
      .catch(() => live && prefsLoaded(null));
    return () => {
      live = false;
    };
  }, [api, embed]);
  // отчёт из «Моих отчётов», пока отчёты уже открыты
  const savedRequest = useEffectEvent(request => loaded && openSaved(request));
  useEffect(() => {
    if (tabRequest?.filters) savedRequest(tabRequest);
  }, [tabRequest]);
  const reportFilters = {
    pipelines: sel,
    preset,
    ...(preset === 'custom' ? { from, to } : {}),
    owners,
    ctl,
    scope,
  };
  const prefsText = JSON.stringify({ tab, reports: reportFilters, journal });
  // адрес — те же условия и экран «Моего дня»; в свои настройки на сервере день не пишем: «today» в меню — свой день
  const dayText = tab === 'day' && dayNow ? JSON.stringify(dayNow) : '';
  const linkText = dayText ? JSON.stringify({ tab, reports: reportFilters, journal, day: dayNow }) : prefsText;
  // история браузера (шаги истории — только
  // переходы): шаг истории — смена вкладки, день из «По дням» «Моего дня», панель сделок за цифрой. Период, воронки,
  // люди, кнопки-фильтры, отбор журнала меняют адрес без шага: ссылка открывает тот же экран, «Назад» не ходит
  // по каждой галочке. Набор текста в поиске журнала — заменой с паузой
  const stepKey = stepKeyOf({ tab, reports: reportFilters, journal, day: tab === 'day' ? dayNow : null });
  linkRef.current = { text: linkText, step: stepKey };
  const restore = useEffectEvent(() => {
    if (!window.location.pathname.endsWith('/reports')) return;
    const p = new URLSearchParams(window.location.search),
      key = p.get('drill');
    p.delete('drill');
    p.delete('r');
    setDrill(key ? { key, query: p.toString() } : null);
    const link = readReportLink();
    // тот же экран, сменилась только панель сделок
    if (!link || stepKeyOf(link) === shown.current) return;
    const target = stepKeyOf(link);
    settling.current = target;
    // экран не сошёлся с адресом за 0,8 с (поправился при показе) — считаем показанным то, что на экране
    setTimeout(() => {
      if (settling.current !== target) return;
      settling.current = null;
      shown.current = linkRef.current.step;
    }, 800);
    if (REPORT_KEYS.includes(link.tab)) setTab(link.tab);
    if (link.reports) applyFilters(link.reports);
    if (link.journal) {
      setJournal(link.journal);
      setJournalKey(k => k + 1);
    }
    if (link.tab === 'day')
      setDaySaved(v => ({ state: link.day && typeof link.day === 'object' ? link.day : null, n: v.n + 1 }));
  });
  useEffect(() => {
    if (embed) return undefined;
    const back = () => restore();
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, [embed]);
  useEffect(() => {
    // «Мой день» ещё не сообщил свой экран — ждём, иначе первый показ дня стал бы лишним шагом
    if (embed || !loaded || (tab === 'day' && !dayNow)) return undefined;
    const write = push => {
      const p = new URLSearchParams(window.location.search);
      p.set('r', linkText);
      const target = window.location.pathname + '?' + p.toString();
      shown.current = stepKey;
      if (window.location.pathname + window.location.search === target) return;
      if (push) window.history.pushState(null, '', target);
      else window.history.replaceState(window.history.state, '', target);
    };
    // после «Назад»: ждём экран из адреса, по дороге ничего не пишем
    if (settling.current) {
      if (settling.current !== stepKey) return undefined;
      settling.current = null;
      shown.current = stepKey;
    }
    // первый показ — адрес сразу (точка отсчёта): «Назад» с перехода вернёт этот экран
    if (!shown.current) {
      write(false);
      return undefined;
    }
    // экран сменился: переход — шаг, остальное — замена адреса сразу; набор в поиске журнала — замена с паузой
    if (shown.current !== stepKey) {
      const step = stepNext.current || JSON.parse(shown.current).tab !== tab;
      stepNext.current = false;
      write(step);
      return undefined;
    }
    const timer = setTimeout(() => write(false), 300);
    return () => clearTimeout(timer);
  }, [embed, loaded, linkText, stepKey, tab, dayNow]);
  useEffect(() => {
    if (embed || !loaded) return undefined;
    const t = setTimeout(
      () =>
        api('/me/report-prefs', { method: 'PUT', body: { state: JSON.parse(prefsText) } }).catch(
          quiet('сохранение фильтров отчётов'),
        ),
      600,
    );
    return () => clearTimeout(t);
  }, [api, embed, loaded, prefsText]);
  const isNone = list => list.length > 0 && list.every(v => v === '∅'),
    noneSel = isNone(sel) || (isNone(owners) && tab !== 'ceo' && tab !== 'day');
  const pipelineIds = isNone(sel)
    ? []
    : sel.filter(v => v !== '∅').length
      ? sel.filter(v => v !== '∅')
      : pipelines.map(p => String(p.id));
  const q = new URLSearchParams({
    pipeline_ids: pipelineIds.join(','),
    from,
    to,
    ...(owners.length && tab !== 'ceo' ? { owner_ids: owners.filter(v => v !== '∅').join(',') } : {}),
    ...(scope === 'new' && (tab === 'ceo' || tab === 'rop') ? { scope: 'new' } : {}),
    // сервер отдаёт только ключи вкладки и проверяет её право (server/report-tabs.js)
    ...(SERVER_TABS.includes(tab) ? { tab } : {}),
  }).toString();
  const endpoint = tab === 'compare' ? '/reports/compare?' : '/reports?';
  // «Мой день» грузит себя сам (src/ReportDay.jsx): период, дата, чей день и «Команда»
  const canLoad = loaded && !!tab && pipelineIds.length > 0 && !noneSel && tab !== 'journal' && tab !== 'day';
  const reportError = useEffectEvent(error => onError(error));
  useEffect(() => {
    if (!canLoad) return;
    let live = true;
    setLoading(true);
    // экран просит отчёт частями: длинные списки — первой порцией, дальше страницами
    api(endpoint + q + (endpoint === '/reports?' ? '&parts=1' : ''))
      .then(r => {
        if (live) setData({ ...r, _ep: endpoint, _tab: tab });
      })
      .catch(error => {
        if (live) reportError(error);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [api, canLoad, q, rev, endpoint, tab]);
  const choose = (k, back, end) => {
    setPreset(k);
    setFrom(daysAgo(back));
    setTo(daysAgo(end));
  };
  const canAllOwners = can(auth, 'reports.compare');
  const openDrill = key => showDrill({ key, query: q });
  // имя сохраняемого отчёта по умолчанию: вкладка, а если выбрана одна воронка или один человек — и они
  const reportTitle = () => {
    const tabName = reportTabs(auth).find(([k]) => k === tab)?.[1] || tr('Отчёт'),
      one = (list, items) => {
        const ids = list.filter(v => v !== '∅');
        return ids.length === 1 ? items.find(i => String(i.id) === ids[0])?.name : null;
      };
    const parts =
      tab === 'journal'
        ? [one(journal?.people || [], users), one(journal?.pipes || [], pipelines)]
        : tab === 'day'
          ? [one(sel, pipelines), dayNow?.who ? one([String(dayNow.who)], users) : null]
          : [one(sel, pipelines), tab === 'ceo' ? null : one(owners, users)];
    return [tabName, ...parts.filter(Boolean)].join(' · ');
  };
  // «Мой день» ставит выбор воронки в свою строку фильтров: одна строка вместо двух
  const pipelinePick = (
    <PipelinePick
      label={tr('Воронка')}
      allLabel={tr('все')}
      noneLabel={tr('не выбрана')}
      pipelines={pipelines}
      pipelineGroups={pipelineGroups}
      favorites={pipelineFavorites}
      selected={sel}
      onChange={setSel}
    />
  );
  return (
    <div className={'reports' + (embed ? ' reports-embed' : '')}>
      <header className="rep-top">
        {!embed && (
          <button className="screen-menu" title={tr('Открыть меню')} onClick={onMenu}>
            <Menu size="md" />
          </button>
        )}
        {!embed && <h1>{tr('ОТЧЁТЫ')}</h1>}
        <div className="rep-tabs btn-group" role="tablist">
          {reportTabs(auth).map(([k, n]) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              className={'btn' + (tab === k ? ' btn-primary' : '')}
              onClick={() => setTab(k)}
            >
              {n}
            </button>
          ))}
        </div>
        {!embed && (
          <SaveReport
            api={api}
            disabled={!loaded}
            defaultName={reportTitle()}
            payload={() => ({
              tab,
              filters:
                tab === 'journal'
                  ? journal || {}
                  : tab === 'day'
                    ? { ...reportFilters, day: dayNow || {} }
                    : reportFilters,
            })}
            onSaved={() => window.dispatchEvent(new CustomEvent('saved-reports-changed'))}
            onError={onError}
          />
        )}
        {/* настройка отчёта — PUT /api/reports/settings (settings.pipelines) */}
        {!embed && can(auth, 'settings.pipelines') && (
          <button className="rep-btn rep-settings btn" onClick={() => setSettingsOpen(true)}>
            <Sliders size="sm" />
            {tr('Настройка')}
          </button>
        )}
      </header>
      {tab === 'journal' && !loaded ? (
        <p className="rep-muted rep-pad rep-body">{tr('Загружаем отчёт…')}</p>
      ) : tab === 'journal' ? (
        <JournalTab
          key={journalKey}
          initial={journal}
          onChange={setJournal}
          api={api}
          pipelines={pipelines}
          pipelineGroups={pipelineGroups}
          pipelineFavorites={pipelineFavorites}
          users={users}
          auth={auth}
          onDeal={onDeal}
          onEntity={onEntity}
          onError={onError}
        />
      ) : (
        <>
          {tab !== 'day' && (
            <div className="rep-filters">
              {pipelinePick}
              {tab !== 'control' && tab !== 'day' && (
                <div className="rep-seg btn-group" role="group" aria-label={tr('Период')}>
                  {presets.map(([k, n, back, end]) => (
                    <button
                      key={k}
                      className={'btn' + (preset === k ? ' active' : '')}
                      onClick={() => choose(k, back, end)}
                    >
                      {n}
                    </button>
                  ))}
                  <button
                    className={'btn' + (preset === 'custom' ? ' active' : '')}
                    onClick={() => setPreset('custom')}
                  >
                    {tr('Свои даты')}
                  </button>
                </div>
              )}
              {tab !== 'control' && tab !== 'day' && preset === 'custom' && (
                <div className="rep-dates">
                  <DateField value={from} max={to} ariaLabel={tr('Период с')} onChange={setFrom} />
                  —
                  <DateField value={to} min={from} ariaLabel={tr('Период по')} onChange={setTo} />
                </div>
              )}
              {(tab === 'ceo' || tab === 'rop') && <ScopeModes scope={scope} onChange={setScope} />}
              {(tab === 'rop' || tab === 'compare' || tab === 'control') && canAllOwners && (
                <Pick
                  label={tr('Менеджеры')}
                  allLabel={tr('все')}
                  noneLabel={tr('не выбраны')}
                  items={users.map(u => [String(u.id), u.name])}
                  selected={owners}
                  onChange={setOwners}
                />
              )}
              {/* «Брошенный после N дн» убран из фильтров: порог один — в «Настройке отчётов» */}
              {tab === 'control' &&
                (() => {
                  const f = data?._tab === 'control' ? data.control_facets : null,
                    n = k => (f ? (f[k]?.total ?? 0) : '…');
                  return (
                    <div className="rep-toggles" role="group" aria-label={tr('Что показать')}>
                      {[
                        ['no_task', tr('Без задач')],
                        ['overdue', tr('Просрочено')],
                      ].map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          aria-pressed={ctl[k]}
                          className={'rep-btn rep-toggle btn' + (ctl[k] ? ' btn-primary' : '')}
                          onClick={() => setCtl(v => ({ ...v, [k]: !v[k] }))}
                        >
                          <span className="rep-check">{ctl[k] && '✓'}</span>
                          {label}
                          <b className="btn-count">{n(k)}</b>
                        </button>
                      ))}
                    </div>
                  );
                })()}
              {loading && <span className="rep-muted">{tr('Считаем…')}</span>}
            </div>
          )}
          <div className="rep-body">
            {!tab ? (
              <p className="rep-muted rep-pad">{tr('Нет доступных отчётов')}</p>
            ) : noneSel && tab !== 'day' ? (
              <p className="rep-muted rep-pad">{tr('Отметьте хотя бы одну воронку и одного менеджера.')}</p>
            ) : tab === 'day' ? (
              loaded && (
                <DayTab
                  key={daySaved.n}
                  initial={daySaved.state}
                  onState={setDayNow}
                  onStep={() => (stepNext.current = true)}
                  pipelinePick={pipelinePick}
                  api={api}
                  auth={auth}
                  users={users}
                  pipelineIds={pipelineIds}
                  onDeal={onDeal}
                  onEntity={onEntity}
                  onDrill={(key, query) => showDrill({ key, query })}
                  onOpenInbox={onOpenInbox}
                  onQuickDeal={onQuickDeal}
                  quickDealId={quickDealId}
                  revision={revision}
                  onError={onError}
                />
              )
            ) : data && data._ep === endpoint && data._tab === tab ? (
              tab === 'ceo' ? (
                <CeoTab data={data} onDrill={openDrill} />
              ) : tab === 'compare' ? (
                <CompareTab data={data} onDrill={openDrill} />
              ) : (
                <ReportRows.Provider value={{ api, token: data.rows_token || '', onStale: () => setRev(v => v + 1) }}>
                  {tab === 'control' ? (
                    <ControlTab data={data} onDeal={onDeal} onDrill={openDrill} ctl={ctl} />
                  ) : (
                    <RopTab data={data} onDeal={onDeal} onDrill={openDrill} />
                  )}
                </ReportRows.Provider>
              )
            ) : (
              <p className="rep-muted rep-pad">{tr('Загружаем отчёт…')}</p>
            )}
          </div>
        </>
      )}
      {drill && (
        <DrillPanel
          api={api}
          query={drill.query}
          drill={drill.key}
          onClose={closeDrill}
          onDeal={onDeal}
          onOpenDeals={(ids, label) => {
            setDrill(null);
            onOpenDeals?.(ids, label);
          }}
          onError={onError}
          embed={embed}
        />
      )}
      {settingsOpen && (
        <SettingsDrawer
          api={api}
          pipelines={pipelines}
          pipelineId={Number(pipelineIds[0])}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            setSettingsOpen(false);
            setRev(v => v + 1);
          }}
          onError={onError}
        />
      )}
    </div>
  );
}
