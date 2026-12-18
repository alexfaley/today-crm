// Звонки и переписка на экране: окно переписки в ленте, подписи звонков, часы плеера, галочки
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  callTitle,
  clockText,
  durationText,
  earlierCount,
  groupConversations,
  lastTouch,
  tickOf,
} from '../src/comms-view.js';

const msg = (id, at, extra = {}) => ({
  id,
  type: 'communication',
  kind: 'message',
  source: 'integration',
  integration_id: 1,
  channel: 'whatsapp',
  peer: '+79001112233',
  direction: 'incoming',
  sort_at: at,
  created_at: at,
  ...extra,
});

test('сообщения одного разговора подряд — одно окно, изменения между ними его не рвут', () => {
  const feed = [
    msg(1, '2026-12-05 09:00:00'),
    { id: 7, type: 'activity', event: 'Сделка создана', sort_at: '2026-12-05 10:00:00' },
    msg(2, '2026-12-05 11:00:00', { direction: 'outgoing' }),
    msg(3, '2026-12-05 12:00:00', { channel: 'telegram', peer: '@oleg' }),
    msg(4, '2026-12-05 13:00:00'),
  ];
  const out = groupConversations(feed);
  assert.deepEqual(
    out.map(item => (item.type === 'conversation' ? item.items.map(i => i.id) : item.type)),
    ['activity', [1, 2], [3], [4]],
  );
  // окно стоит на месте последнего сообщения
  assert.equal(out[1].sort_at, '2026-12-05 11:00:00');
});

test('звонок и сообщение, записанное руками, рвут окно', () => {
  const call = { id: 5, type: 'communication', kind: 'call', source: 'integration', sort_at: '2026-12-05 10:30:00' };
  const manual = { ...msg(6, '2026-12-05 11:30:00'), source: 'manual' };
  const out = groupConversations([msg(1, '2026-12-05 10:00:00'), call, msg(2, '2026-12-05 11:00:00'), manual]);
  assert.deepEqual(
    out.map(item => item.type),
    ['conversation', 'communication', 'conversation', 'communication'],
  );
});

test('подписи звонка, длительность, часы плеера, галочки, «ещё N раньше»', () => {
  assert.equal(callTitle({ direction: 'incoming', status: 'answered' }), 'Входящий звонок');
  assert.equal(callTitle({ direction: 'incoming', status: 'missed' }), 'Пропущенный звонок');
  assert.equal(callTitle({ direction: 'outgoing', status: 'answered' }), 'Исходящий звонок');
  assert.equal(durationText(157), '2 мин 37 с');
  assert.equal(durationText(45), '45 с');
  assert.equal(durationText(120), '2 мин');
  assert.equal(durationText(3900), '1 ч 5 мин');
  assert.equal(clockText(157), '2:37');
  assert.equal(clockText(3725), '1:02:05');
  assert.deepEqual(tickOf('read'), { title: 'Прочитано', mark: '✓✓', status: 'read' });
  assert.equal(tickOf('pending').title, 'Отправляется');
  assert.equal(earlierCount(5), '');
  assert.equal(earlierCount(13), '8');
  assert.equal(earlierCount(200), '99+');
});

test('последнее касание — самый свежий звонок или сообщение из подключения', () => {
  const rows = [
    { id: 3, kind: 'email', source: 'manual' },
    { id: 2, kind: 'call', source: 'integration' },
    { id: 1, kind: 'message', source: 'integration', channel: 'whatsapp' },
  ];
  assert.equal(lastTouch(rows).id, 2);
  assert.equal(lastTouch([]), null);
});

test('два скрытых собеседника подряд — два окна: разговор различает ключ сервера thread, а не показанный «скрыто»', () => {
  const hidden = { peer: 'скрыто' };
  const out = groupConversations([
    msg(1, '2026-12-05 09:00:00', { ...hidden, thread: 'k-anna' }),
    msg(2, '2026-12-05 09:10:00', { ...hidden, thread: 'k-boris' }),
    msg(3, '2026-12-05 09:20:00', { ...hidden, thread: 'k-boris' }),
  ]);
  assert.deepEqual(
    out.map(item => [item.key, item.items.map(i => i.id)]),
    [
      ['k-anna', [1]],
      ['k-boris', [2, 3]],
    ],
  );
});

test('у каждого аккаунта мессенджера свой канал: значок — по мессенджеру, название — от подключения', async () => {
  const { channelBrand, nameChannels } = await import('../src/channel-brand.js');
  const { channelTitle } = await import('../src/comms-view.js');
  for (const code of ['telegram', 'telegram_7654321', 'tg_personal', 'tg_personal_266640932'])
    assert.equal(channelBrand(code), 'telegram');
  assert.equal(channelBrand('whatsapp'), 'whatsapp');
  for (const code of ['telegram_bot', 'tg', 'max', 'email', '', null]) assert.equal(channelBrand(code), null);
  // без названия от подключения канал называется по мессенджеру
  assert.equal(channelTitle('tg_personal_266640932'), 'Telegram');
  nameChannels([
    { code: 'tg_personal_266640932', title: 'Telegram · Иван Продавец' },
    { code: 'tg_personal_555', title: 'Telegram · Отдел продаж' },
  ]);
  assert.equal(channelTitle('tg_personal_266640932'), 'Telegram · Иван Продавец');
  assert.equal(channelTitle('tg_personal_555'), 'Telegram · Отдел продаж');
  assert.equal(channelTitle('whatsapp'), 'WhatsApp');
  nameChannels([]);
  assert.equal(channelTitle('tg_personal_555'), 'Telegram');
});
