import { t } from './i18n.js';
import { useState } from 'react';
import { Note, Pin, Unpin } from './icons.jsx';
import './deal-note.css';
import { RichText } from './RichText.jsx';
import AttachmentThumbs from './AttachmentThumbs.jsx';

export default function DealNote({ note, onPin, formatDate }) {
  // onPin нет — закреплять нельзя (нет права notes.create): кнопки нет
  const [busy, setBusy] = useState(false);
  const pinned = !!note.pinned;
  async function toggle() {
    setBusy(true);
    try {
      await onPin(note.id, !pinned);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={'timeline-item note-card deal-note' + (pinned ? ' is-pinned' : '')}>
      <span className="timeline-icon note-icon" aria-hidden="true">
        <Note size="md" />
      </span>
      <div className="deal-note-body">
        {/* время, автор и текст одной строкой, как задачи и сообщения ленты */}
        <div className="journal-line deal-note-line">
          <time>{formatDate(note.created_at)}</time> <b>{note.author || t('Система')}</b> <RichText text={note.body} />
        </div>
        <AttachmentThumbs files={note.attachments || []} />
      </div>
      {onPin && (
        <button
          className="deal-note-pin btn btn-icon btn-sm"
          disabled={busy}
          onClick={toggle}
          title={pinned ? t('Открепить примечание') : t('Закрепить примечание')}
          aria-label={pinned ? t('Открепить примечание') : t('Закрепить примечание')}
        >
          {pinned ? <Unpin size="sm" /> : <Pin size="sm" />}
        </button>
      )}
    </div>
  );
}
