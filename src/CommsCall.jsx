// today CRM: звонок из подключения в ленте: направление, номер, длительность, подключение, плеер записи
// и «Итог звонка». Плеер — свой, на <audio> с кнопкой и шкалой: запись идёт маршрутом CRM
// (GET /api/communications/:id/recording отвечает кусками, 206), адрес у сервиса браузер не видит
import { useEffect, useRef, useState } from 'react';
import { t, intlLocale } from './i18n.js';
import { appPath } from './app-base.js';
import { api } from './api.js';
import { journalTime } from './journal-date.js';
import { MAX_FILE_BYTES, namePasted, uploadAttachment } from './deal-files.js';
import { callMissed, callTitle, clockText, durationText } from './comms-view.js';
import { CallDirection } from './CommsParts.jsx';
import AttachmentThumbs from './AttachmentThumbs.jsx';
import { Close, Pause, Play } from './icons.jsx';
import './comms.css';

const RATES = [1, 1.5, 2];
const rateText = rate => new Intl.NumberFormat(intlLocale()).format(rate) + '×';

export function CallPlayer({ id, duration = 0, inline = false }) {
  const audio = useRef(null);
  const [playing, setPlaying] = useState(false),
    [at, setAt] = useState(0),
    [length, setLength] = useState(Number(duration) || 0),
    [rate, setRate] = useState(1),
    [waiting, setWaiting] = useState(false), // запись ещё грузится: «Загрузка…» вместо часов
    [error, setError] = useState('');
  useEffect(() => {
    if (audio.current) audio.current.playbackRate = rate;
  }, [rate]);
  const toggle = async () => {
    const el = audio.current;
    if (!el) return;
    setError('');
    if (!el.paused) return el.pause();
    try {
      await el.play();
    } catch {
      setError(t('Запись не открылась'));
    }
  };
  const seek = value => {
    const el = audio.current;
    setAt(value);
    if (el && Number.isFinite(el.duration)) el.currentTime = value;
  };
  return (
    <div className={'comms-player' + (inline ? ' is-inline' : '')} role="group" aria-label={t('Запись звонка')}>
      <button
        type="button"
        className="btn btn-icon btn-sm"
        aria-label={playing ? t('Пауза') : t('Слушать')}
        title={playing ? t('Пауза') : t('Слушать')}
        aria-busy={waiting || undefined}
        onClick={toggle}
      >
        {playing ? <Pause size="sm" /> : <Play size="sm" />}
      </button>
      <input
        type="range"
        className="comms-track"
        aria-label={t('Перемотка')}
        min="0"
        max={length || 0}
        step="0.1"
        value={Math.min(at, length || 0)}
        onChange={event => seek(Number(event.target.value))}
      />
      <span className="comms-clock" aria-live="polite">
        {waiting ? t('Загрузка…') : `${clockText(at)} / ${clockText(length)}`}
      </span>
      {/* в строке ленты скорость — только во время прослушивания */}
      {(!inline || playing || rate !== 1) && (
        <button
          type="button"
          className="btn btn-sm comms-rate"
          aria-label={t('Скорость {0}', { 0: rateText(rate) })}
          onClick={() => setRate(RATES[(RATES.indexOf(rate) + 1) % RATES.length])}
        >
          {rateText(rate)}
        </button>
      )}
      {error && (
        <span className="comms-player-error" role="alert">
          {error}
        </span>
      )}
      <audio
        ref={audio}
        preload="none"
        src={appPath(`/api/communications/${id}/recording`)}
        onPlay={() => setPlaying(true)}
        onPause={() => {
          setPlaying(false);
          setWaiting(false);
        }}
        onEnded={() => setPlaying(false)}
        onWaiting={() => setWaiting(true)}
        onPlaying={() => setWaiting(false)}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={event => setAt(event.currentTarget.currentTime)}
        onLoadedMetadata={event => {
          const el = event.currentTarget;
          el.playbackRate = rate;
          if (Number.isFinite(el.duration) && el.duration > 0) setLength(el.duration);
        }}
        onError={() => {
          setPlaying(false);
          setWaiting(false);
          setError(t('Запись не открылась'));
        }}
      />
    </div>
  );
}

// «Итог звонка»: поле под строкой звонка открывается по кнопке в строке (звонок занимал три
// строки); Cmd+V скриншота — файл к итогу (вложения сделки)
function CallSummary({ item, dealId, upload, onChanged, onError, onClose }) {
  const [text, setText] = useState(item.body || ''),
    [pasted, setPasted] = useState([]),
    [busy, setBusy] = useState(false);
  const paste = event => {
    if (!upload) return;
    const files = [...(event.clipboardData?.files || [])].filter(file => file.size <= MAX_FILE_BYTES);
    if (!files.length) return;
    event.preventDefault();
    setPasted(list => [...list, ...files.map(namePasted)]);
  };
  const save = async () => {
    const body = text.trim();
    if (busy || (!body && !pasted.length)) return;
    setBusy(true);
    try {
      const added = [];
      for (const file of pasted) added.push(await uploadAttachment('deal', dealId, file));
      const files = [...(item.attachments || []), ...added];
      await api(`/deals/${dealId}/communications/${item.id}`, {
        method: 'PATCH',
        body: { body, ...(added.length ? { attachment_ids: files.map(file => file.id) } : {}) },
      });
      onClose();
      await onChanged?.();
    } catch (error) {
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="comms-summary-edit">
      <div className="comms-summary-row">
        <textarea
          className="field comms-summary-field"
          rows={1}
          aria-label={t('Итог звонка')}
          placeholder={t('Итог звонка: о чём договорились')}
          value={text}
          onChange={event => setText(event.target.value)}
          onPaste={paste}
          autoFocus
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save();
            if (event.key === 'Escape') onClose();
          }}
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy || (!text.trim() && !pasted.length)}
          onClick={save}
        >
          {busy ? t('Сохраняю…') : t('Сохранить')}
        </button>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          {t('Отмена')}
        </button>
      </div>
      {pasted.length > 0 && (
        <ul className="comms-summary-files">
          {pasted.map((file, index) => (
            <li key={file.name + index}>
              {file.name}
              <button
                type="button"
                className="btn btn-icon btn-sm"
                aria-label={t('Убрать файл {0}', { 0: file.name })}
                onClick={() => setPasted(list => list.filter((_, i) => i !== index))}
              >
                <Close size="xs" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// строка звонка: время, кто, направление, номер, длительность, плеер и итог — одной строкой; поле итога — под ней,
// по кнопке. edit — можно записать итог (deals.edit; в заявке «Входящих» итога нет: отвечают из сделки),
// star — кнопка «важное» ленты сделки
export default function CallEntry({ item, dealId, edit = false, upload = false, onChanged, onError, star = null }) {
  const missed = callMissed(item);
  const [editing, setEditing] = useState(false);
  const meta = [item.peer, item.duration_sec > 0 ? durationText(item.duration_sec) : '', item.link_name || ''].filter(
    Boolean,
  );
  const body = (item.body || '').trim();
  return (
    <div
      className={
        'timeline-item deal-communication comms-call' +
        (missed ? ' is-missed' : '') +
        (item.important ? ' is-important' : '')
      }
    >
      <div className="comms-call-main">
        <div className="journal-line comms-call-line">
          <span className="comms-line-text" title={body ? t('Итог звонка:') + ' ' + body : undefined}>
            <time>{journalTime(item.created_at)}</time> <b>{item.author || t('Система')}</b>{' '}
            <span className="comms-inline">
              <CallDirection row={item} />
            </span>
            <strong className="comms-call-title">{callTitle(item)}</strong>
            {meta.map(part => (
              <span key={part} className="comms-call-meta">
                {' · '}
                {part}
              </span>
            ))}
            {body && !editing && (
              <span className="comms-summary-text">
                {' '}
                <span className="comms-summary-label">{t('Итог звонка:')}</span> {body}
              </span>
            )}
          </span>
          {item.has_recording && <CallPlayer id={item.id} duration={item.duration_sec} inline />}
          {edit && !missed && !editing && (
            <button type="button" className="btn btn-ghost btn-sm comms-summary-open" onClick={() => setEditing(true)}>
              {body ? t('Изменить итог') : t('Добавить итог')}
            </button>
          )}
        </div>
        {editing && (
          <CallSummary
            item={item}
            dealId={dealId}
            upload={upload}
            onChanged={onChanged}
            onError={onError}
            onClose={() => setEditing(false)}
          />
        )}
        {!editing && item.attachments?.length > 0 && <AttachmentThumbs files={item.attachments} />}
      </div>
      {star}
    </div>
  );
}
