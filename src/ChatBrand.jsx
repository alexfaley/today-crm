// today CRM: значок канала переписки на плашке свёрнутого чата и на карточке воронки («2 · ждёт ответа 4 мин»),
// главный набор. Цвета каналов — src/chat-dock.css
import { Chat, TelegramBrand, Whatsapp } from './icons.jsx';
import { channelBrand } from './channel-brand.js';

export default function ChatBrand({ channel }) {
  const brand = channelBrand(channel);
  if (brand === 'whatsapp') return <Whatsapp size="sm" className="chat-brand is-whatsapp" />;
  if (brand === 'telegram') return <TelegramBrand size="sm" className="chat-brand is-telegram" />;
  return <Chat size="sm" className="chat-brand" />;
}
