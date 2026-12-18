// today CRM: скелет сделки («обязательно!»). Карточка не успела подгрузиться заранее
// (src/prefetch.js) — страница сделки открывается сразу: название, номер, воронка, этап, бюджет, ответственный,
// компания и контакт берутся из карточки доски или строки списка (src/deal-hints.js), остальное — серыми полосами,
// пока не придёт ответ сервера (main.jsx openDeal). Раскладка и стили — те же, что у DealPage, отдельный файл экрана.
import { t as tr } from './i18n.js';
import { money } from './money.js';
import { Back, ChevronDown } from './icons.jsx';
import DetailResizer, { useDetailSplit } from './DetailResizer.jsx';
import { stageDuration } from './deal-stage-time.js';
import './deal-page.css';
import './deal-timeline.css';
import './deal-skeleton.css';

const TABS = ['Сделка', 'Задачи', 'Файлы', 'Другие сделки'];

export default function DealSkeleton({ hint, stages = [], phone, onBack }) {
  const split = useDetailSplit();
  const stage = stages.find(s => s.id === hint.stage_id),
    active = stages.filter(s => s.kind === 'active'),
    current = active.findIndex(s => s.id === hint.stage_id),
    closed = stage && stage.kind !== 'active';
  const rows = [
    [tr('Ответственный'), hint.owner_name],
    [tr('Компания'), hint.company_name],
    [tr('Контакт'), hint.contact_name],
    [tr('Бюджет'), hint.price ? money(hint.price) : ''],
  ];
  return (
    <div
      ref={split.layoutRef}
      className={'detail-layout deal-detail resizable-detail deal-skeleton' + (phone ? ' is-phone phone-tab-deal' : '')}
      style={phone ? undefined : split.style}
      aria-busy="true"
    >
      <div className="detail-left">
        <div className="detail-hero">
          <div className="detail-heading">
            <button onClick={onBack} title={tr('К сделкам')}>
              <Back size="md" />
            </button>
            <h1>{hint.name}</h1>
          </div>
          <div className="detail-id">#{hint.id}</div>
          <div className="deal-stage-picker">
            <button className="deal-pipeline-button" disabled>
              {hint.pipeline_name || tr('Воронка')}
              <ChevronDown size="xs" />
            </button>
            <button disabled>
              <span>
                {hint.stage_name || stage?.name || ''}{' '}
                {(hint.stage_since || hint.created_at) && (
                  <em className="deal-stage-age">({stageDuration(hint.stage_since || hint.created_at)})</em>
                )}
              </span>
              <ChevronDown size="sm" />
            </button>
            <span className="deal-stage-bar" aria-hidden="true">
              {active.map((s, i) => (
                <i
                  key={s.id}
                  style={{
                    background: closed
                      ? stage.color || 'var(--accent-line)'
                      : i <= current
                        ? s.color || 'var(--accent-line)'
                        : undefined,
                  }}
                />
              ))}
            </span>
          </div>
          {!phone && (
            <div className="detail-tabs">
              {TABS.map((name, i) => (
                <button key={name} className={i === 0 ? 'active' : ''} disabled>
                  {tr(name)}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="detail-fields deal-inline-fields">
          {rows.map(([label, value]) => (
            <div className="deal-inline-row" key={label}>
              <span className="deal-inline-label">{label}</span>
              <div className="deal-inline-value">
                {value ? <span>{value}</span> : <i className="deal-skeleton-line is-short" />}
              </div>
            </div>
          ))}
        </div>
      </div>
      {!phone && <DetailResizer split={split} />}
      <div className="detail-timeline">
        <div className="timeline-scroll deal-skeleton-feed" role="status" aria-label={tr('Загружаем…')}>
          {[0, 1, 2].map(n => (
            <div className="deal-skeleton-item" key={n}>
              <i className="deal-skeleton-line is-short" />
              <i className="deal-skeleton-line" />
              <i className="deal-skeleton-line is-mid" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
