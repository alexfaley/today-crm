// today CRM: окно чата в главном наборе. Здесь только приём openChat (src/chat-open.js): само окно,
// плашки и их состояние — ленивый кусок src/ChatRoot.jsx. Он грузится при первом открытии чата или сразу, если
// в браузере сохранены свёрнутые плашки. Стили плашек и значка канала — src/chat-dock.css, главный набор
import React, { useEffect, useState } from 'react';
import { OPEN_CHAT_EVENT, chatInbox } from './chat-open.js';
import { ChatRoot } from './screens.jsx';
import './chat-dock.css';

// плашки с прошлого раза (ключ — src/chat-store.js)
const hasDock = () => {
  try {
    return JSON.parse(localStorage.getItem('today-crm:chat') || '{}').dock?.length > 0;
  } catch {
    return false;
  }
};

export default function ChatDock(props) {
  const [on, setOn] = useState(hasDock);
  useEffect(() => {
    const listen = event => {
      if (!chatInbox.ready) chatInbox.queue.push(event.detail || {});
      setOn(true);
    };
    window.addEventListener(OPEN_CHAT_EVENT, listen);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, listen);
  }, []);
  return (
    on && (
      <React.Suspense fallback={null}>
        <ChatRoot {...props} />
      </React.Suspense>
    )
  );
}
