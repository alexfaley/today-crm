// today CRM: значки звонков и каналов переписки: в колонке даты ленты, в строке звонка, в шапке окна
// переписки, в меню «Написать» и у телефона контакта. Цвета — токены, крупнее в колонке даты — src/comms.css
import { CallIn, CallMissed, CallOut, Chat, Email, TelegramBrand, Whatsapp } from './icons.jsx';
import { callIcon, channelTitle, hasCommsIcon, isServiceCall, isServiceMessage } from './comms-view.js';
import { channelBrand } from './channel-brand.js';
import './comms.css';

export function ChannelIcon({ code, label = false }) {
  const a11y = label ? { 'aria-label': channelTitle(code), role: 'img' } : {};
  const brand = channelBrand(code);
  if (brand === 'whatsapp') return <Whatsapp size="sm" className="comms-brand comms-brand-whatsapp" {...a11y} />;
  if (brand === 'telegram') return <TelegramBrand size="sm" className="comms-brand comms-brand-telegram" {...a11y} />;
  if (code === 'email') return <Email size="sm" className="comms-brand comms-brand-other" {...a11y} />;
  return <Chat size="sm" className="comms-brand comms-brand-other" {...a11y} />;
}

export function CallDirection({ row, kind = callIcon(row) }) {
  if (kind === 'missed') return <CallMissed size="sm" className="comms-ico comms-ico-missed" />;
  if (kind === 'in') return <CallIn size="sm" className="comms-ico comms-ico-in" />;
  return <CallOut size="sm" className="comms-ico comms-ico-out" />;
}

// значок записи из подключения: звонок по направлению, переписка — канал, письмо — конверт; иначе ничего
export function CommsIcon({ item }) {
  if (!hasCommsIcon(item)) return null;
  if (item.type === 'conversation') return <ChannelIcon code={item.items[0].channel} />;
  if (isServiceCall(item)) return <CallDirection row={item} />;
  if (isServiceMessage(item)) return <ChannelIcon code={item.channel} />;
  return <Email size="sm" className={'comms-ico comms-ico-mail-' + item.direction} />;
}

// значок в колонке даты ленты: значки записей стоят одной полосой
export function CommsRail({ item }) {
  if (!hasCommsIcon(item)) return null;
  return (
    <span className="comms-rail">
      <CommsIcon item={item} />
    </span>
  );
}
