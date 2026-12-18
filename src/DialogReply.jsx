import { useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { Send } from './icons.jsx';
import { chatStore } from './chat-store.js';

// Адресата выбирает сервер по сохранённой строке. Черновики разделены по сотруднику, аккаунту и собеседнику.
export default function DialogReply({ user, item, account, last, onSent }) {
  const key = 'dialog:' + user + ':' + item.thread;
  const [text, setText] = useState(() => chatStore.draft(key));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef(null);
  const update = value => {
    setText(value);
    chatStore.setDraft(key, value);
  };
  if (!account || !last || account.status === 'reauth' || import.meta.env.VITE_PUBLIC_DEMO === '1')
    return <footer className="dialogs-lead-footer">{t('Только для просмотра')}</footer>;
  const submit = async e => {
    e.preventDefault();
    if (sending || !text.trim()) return;
    setSending(true);
    setError('');
    try {
      const row = await api('/chats/' + encodeURIComponent(item.thread) + '/messages', {
        method: 'POST',
        body: {
          ...(item.chat_id ? { chat_id: item.chat_id } : { lead_id: item.lead_id }),
          message_id: last.id,
          text: text.trim(),
        },
      });
      if (chatStore.draft(key) === text) update('');
      onSent(row);
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };
  return (
    <form className="dialog-reply" onSubmit={submit}>
      {!!item.telegram_group && <strong>{t('Ответ увидят все участники группы.')}</strong>}
      {error && <span role="alert">{error}</span>}
      <textarea
        ref={input}
        rows={1}
        maxLength={4096}
        aria-label={t('Сообщение')}
        placeholder={t('Написать сообщение…')}
        value={text}
        readOnly={sending}
        onChange={e => update(e.target.value)}
        onKeyDown={e => {
          if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            !window.matchMedia('(pointer: coarse)').matches
          ) {
            e.preventDefault();
            e.currentTarget.form.requestSubmit();
          }
        }}
      />
      <button
        className="btn btn-primary"
        type="submit"
        disabled={!text.trim() || sending}
        aria-label={t('Отправить')}
        title={t('Отправить')}
      >
        <Send size="md" />
        <span>{sending ? t('Отправка…') : t('Отправить')}</span>
      </button>
    </form>
  );
}
