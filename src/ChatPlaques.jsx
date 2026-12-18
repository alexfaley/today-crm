// today CRM: плашки свёрнутых переписок справа внизу, часть ленивого
// куска src/ChatRoot.jsx. Плашка: инициалы, имя · сделка, канал и последнее сообщение («Вы: …»),
// счётчик новых, «×». Щелчок — окно снова. Счётчики обновляются при показе и по событиям переписки (ждущий запрос,
// src/comms-live.js). Стили — src/chat-dock.css (главный набор)
import { useEffect } from 'react';
import { t } from './i18n.js';
import { api } from './api.js';
import { quiet } from './quiet.js';
import { chatStore } from './chat-store.js';
import { onCommsEvents } from './comms-live.js';
import { Close } from './icons.jsx';
import ChatBrand from './ChatBrand.jsx';

const initials = name =>
  String(name || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(word => word[0].toUpperCase())
    .join('') || '…';

// разговор плашки в ответе GET /deals/:id/conversations
const findConversation = (list, item) =>
  list.find(conv =>
    item.thread ? conv.thread === item.thread : conv.contact_id === item.contact_id && conv.channel === item.channel,
  );

async function refreshDocked(items) {
  for (const item of items) {
    try {
      const info = await api(`/deals/${item.deal_id}/conversations`);
      const conv = findConversation(info.conversations, item);
      chatStore.updateDock(item.key, {
        deal_name: info.deal?.name || item.deal_name,
        ...(conv
          ? {
              title: conv.contact_name || conv.peer || item.title,
              last_text: conv.last_text || '',
              last_direction: conv.last_direction || '',
              unseen: conv.unseen || 0,
            }
          : {}),
      });
    } catch (error) {
      // сделку закрыли от сотрудника или удалили — плашка больше не нужна
      if (error?.status === 404) chatStore.dismiss(item.key);
    }
  }
}

export default function ChatPlaques({ dock, beside }) {
  // счётчики плашек: при показе и по событиям переписки их сделок
  const dockKeys = dock.map(item => item.key).join(',');
  useEffect(() => {
    if (!dockKeys) return undefined;
    refreshDocked(chatStore.get().dock).catch(quiet('плашки чата'));
    return onCommsEvents(({ reset, events }) => {
      const dock = chatStore.get().dock;
      const deals = new Set(events.map(event => Number(event.deal_id)));
      const touched = reset ? dock : dock.filter(item => deals.has(Number(item.deal_id)));
      if (touched.length) refreshDocked(touched).catch(quiet('плашки чата'));
    });
  }, [dockKeys]);

  return (
    <ul className={'chat-dock' + (beside ? ' is-beside' : '')} aria-label={t('Свёрнутые переписки')}>
      {dock.map(item => (
        <li key={item.key} className="chat-plaque">
          <button
            type="button"
            className="chat-plaque-open"
            onClick={() => chatStore.open(item)}
            aria-label={t('Открыть переписку: {0}', { 0: item.title || item.deal_name })}
          >
            <span className="chat-avatar" aria-hidden="true">
              {initials(item.title)}
            </span>
            <span className="chat-plaque-text">
              <span className="chat-plaque-title">
                <b>{item.title || t('Переписка')}</b>
                {item.deal_name ? ` · ${item.deal_name}` : ''}
              </span>
              <span className="chat-plaque-last">
                <ChatBrand channel={item.channel} />
                <span>
                  {item.last_direction === 'outgoing' && item.last_text ? t('Вы: ') : ''}
                  {item.last_text || t('Новая переписка')}
                </span>
              </span>
            </span>
            {item.unseen > 0 && <span className="chat-plaque-count">{item.unseen}</span>}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            aria-label={t('Закрыть плашку')}
            title={t('Закрыть')}
            onClick={() => chatStore.dismiss(item.key)}
          >
            <Close size="sm" />
          </button>
        </li>
      ))}
    </ul>
  );
}
