// today CRM: окно чата и плашки. Ленивый кусок: грузится
// при первом openChat или когда в браузере сохранены плашки (src/ChatDock.jsx). Открыто одно окно, свёрнутые —
// плашки справа внизу (src/ChatPlaques.jsx); окно — свой ленивый кусок src/ChatWindow.jsx. На телефоне плашек нет:
// окно во весь экран, «←» его закрывает
import React, { useEffect } from 'react';
import { chatStore, useChat } from './chat-store.js';
import { OPEN_CHAT_EVENT, chatInbox } from './chat-open.js';
import { ChatWindow } from './screens.jsx';
import ChatPlaques from './ChatPlaques.jsx';

export default function ChatRoot({ auth, phone = false, quickOpen = false, onOpenDeal, onError, onOpenChange }) {
  const chat = useChat();

  // открыть разговор: событие от ленты, значков у контакта, быстрого окна, карточки воронки; что пришло, пока кусок
  // грузился, — из очереди src/chat-open.js
  useEffect(() => {
    const listen = event => chatStore.open(event.detail || {});
    chatInbox.queue.splice(0).forEach(target => chatStore.open(target));
    chatInbox.ready = true;
    window.addEventListener(OPEN_CHAT_EVENT, listen);
    return () => {
      chatInbox.ready = false;
      window.removeEventListener(OPEN_CHAT_EVENT, listen);
    };
  }, []);

  const open = chat.open;
  useEffect(() => onOpenChange?.(!!open), [open, onOpenChange]);
  return (
    <>
      {open && (
        <React.Suspense fallback={null}>
          <ChatWindow
            key={open.deal_id}
            target={open}
            auth={auth}
            phone={phone}
            onBack={open.back === 'quick' && quickOpen ? () => chatStore.close() : null}
            onMinimize={() => chatStore.minimize()}
            onClose={() => chatStore.close()}
            onOpenDeal={id => {
              chatStore.minimize();
              onOpenDeal?.(id);
            }}
            onError={onError}
          />
        </React.Suspense>
      )}
      {!phone && chat.dock.length > 0 && <ChatPlaques dock={chat.dock} beside={!!open} />}
    </>
  );
}
