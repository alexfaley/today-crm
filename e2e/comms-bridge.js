// Мостик звонков и переписки в автотестах: подключения телефонии и переписки заводятся через API
// настроек, события приходят по ключу подключения в /api/v1. Тесты с мостиком — commsTest (e2e/fixtures.js): идут
// по одному на сервер, после каждого подключения удаляются и выключаются (cleanBridges в afterEach файла)
import Database from 'better-sqlite3';
import { e2eDbPath } from '../scripts/e2e-paths.mjs';
import { expect, uniqueName, uniquePhone } from './fixtures.js';

// все подключения выключены: на сервере теста их заводят только тесты с мостиком
export async function linksOff(api) {
  for (const link of await api.get('/api/integrations/links'))
    if (link.active) await api.patch(`/api/integrations/links/${link.id}`, { active: false });
}
// подключения мостика теста: после теста удаляются вместе с вебхуками — у сервера предел 20 адресов
const bridgeLinks = new Set();
// удаление подключения после теста. Подключение со звонками и сообщениями CRM не удаляет (409, его выключают:
// финальная проверка, M1), поэтому уборка сначала отвязывает переписку подключения прямо в базе сервера теста. Путь
// к базе — из того же модуля, что у сервера (scripts/e2e-paths.mjs), по порту из адреса запроса: уборка не знает
// раскладку папок сервера. Только для уборки, не для проверок
export async function deleteLink(api, id) {
  const path = `/api/integrations/links/${id}`;
  const first = await api.request.fetch(path, { method: 'DELETE' });
  if (first.status() !== 409) {
    expect(first.ok(), `DELETE ${path}: ${first.status()} ${await first.text()}`).toBeTruthy();
    return;
  }
  const port = new URL(first.url()).port;
  const db = new Database(e2eDbPath(port));
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('UPDATE deal_communications SET integration_id=NULL WHERE integration_id=?').run(id);
  } finally {
    db.close();
  }
  await api.call('DELETE', path);
}
// после каждого теста подключения удаляются и выключаются: соседние файлы на том же сервере видят CRM без них
export async function cleanBridges(api) {
  for (const id of bridgeLinks) await deleteLink(api, id);
  bridgeLinks.clear();
  await linksOff(api);
}

// мостик: подключение телефонии и переписки с ключами; send(path, body) — событие по ключу подключения
export async function bridge(api, request, urls = {}) {
  const [pipeline] = await api.pipelines();
  const make = async ({ url, ...body }) => {
    const link = await api.post('/api/integrations/links', {
      url: url || 'https://bridge.example.com/hook',
      pipeline_id: pipeline.id,
      ...body,
    });
    bridgeLinks.add(link.id);
    return link;
  };
  const phone = await make({ name: uniqueName('ДемоТел'), kind: 'telephony', channels: [], url: urls.phone });
  const chat = await make({
    name: uniqueName('ДемоЧат'),
    kind: 'messaging',
    url: urls.chat,
    channels: [
      { code: 'whatsapp', title: 'WhatsApp' },
      { code: 'telegram', title: 'Telegram' },
    ],
  });
  const send = async (token, method, path, body) => {
    let reply = await request.fetch(path, { method, data: body, headers: { Authorization: `Bearer ${token}` } });
    // предел частоты мостика (30 сразу, дальше 10 в секунду): ждём, сколько сказал сервер, как настоящий мостик
    while (reply.status() === 429) {
      await new Promise(wake => setTimeout(wake, Number(reply.headers()['retry-after'] || 1) * 1000));
      reply = await request.fetch(path, { method, data: body, headers: { Authorization: `Bearer ${token}` } });
    }
    expect(reply.ok(), `${method} ${path}: ${reply.status()} ${await reply.text()}`).toBeTruthy();
    return reply.json();
  };
  let seq = 0;
  const id = () => uniqueName('ext').replace(/\s/g, '-') + ++seq;
  return {
    phoneLink: phone,
    chatLink: chat,
    call: body => send(phone.token, 'POST', '/api/v1/calls', { external_id: id(), direction: 'incoming', ...body }),
    message: body =>
      send(chat.token, 'POST', '/api/v1/messages', {
        external_id: id(),
        direction: 'incoming',
        channel: 'whatsapp',
        ...body,
      }),
    status: (messageId, body) => send(chat.token, 'PATCH', `/api/v1/messages/${messageId}`, body),
  };
}

// сделка с контактом и телефоном
export async function dealWithContact(api, title = 'Сделка звонков') {
  const [stage] = await api.stages();
  const phone = uniquePhone();
  const name = uniqueName('Ирина');
  // ответ на создание контакта несёт номер, имя берём своё
  const contact = { ...(await api.post('/api/contacts', { name, phone: phone.input })), name };
  const dealName = uniqueName(title);
  const deal = { ...(await api.createDeal(dealName, stage.id, { contact_id: contact.id })), name: dealName };
  return { deal, contact, phone };
}

// ящик «Почта» для тестов писем: подключение с вебхуком в никуда (127.0.0.1:9 — письмо уходит в очередь, мостика
// нет) и letter(тело) — письмо от мостика по ключу подключения
export async function mailBox(api, request, name = 'Почта') {
  const [pipeline] = await api.pipelines();
  const tag = uniqueName('m').replace(/\W+/g, '').toLowerCase();
  const address = `sales-${tag}@demo-firma.test`;
  const link = await api.post('/api/integrations/links', {
    name: uniqueName(name),
    kind: 'mail',
    url: 'http://127.0.0.1:9/webhook',
    pipeline_id: pipeline.id,
    mailbox: address,
    personal: false,
    inbox_unknown: false,
  });
  bridgeLinks.add(link.id);
  let seq = 0;
  const letter = async body => {
    const data = {
      channel: 'email',
      direction: 'incoming',
      message_id: `${tag}-${++seq}@client.test`,
      to: [address],
      ...body,
    };
    const headers = { Authorization: `Bearer ${link.token}` };
    let reply = await request.fetch('/api/v1/messages', { method: 'POST', data, headers });
    while (reply.status() === 429) {
      await new Promise(wake => setTimeout(wake, Number(reply.headers()['retry-after'] || 1) * 1000));
      reply = await request.fetch('/api/v1/messages', { method: 'POST', data, headers });
    }
    expect(reply.ok(), `письмо: ${reply.status()} ${await reply.text()}`).toBeTruthy();
    return { ...(await reply.json()), message_id: data.message_id };
  };
  return { link, address, letter };
}

// сделка с контактом и почтой
export async function dealWithMail(api, title = 'Сделка писем') {
  const [stage] = await api.stages();
  const name = uniqueName('Ирина');
  const email = `${uniqueName('irina').replace(/\W+/g, '').toLowerCase()}@kedr-demo.test`;
  const contact = { ...(await api.post('/api/contacts', { name, email })), name, email };
  const dealName = uniqueName(title);
  const deal = { ...(await api.createDeal(dealName, stage.id, { contact_id: contact.id })), name: dealName };
  return { deal, contact };
}

// письмо без ключа разговора и номера цепочки — как строки, записанные до почты в окне чата (загрузчики, прежние
// версии): в окне у него нет вкладки, «Ответить» в ленте открывает черновик без разговора. Других способов получить
// такое письмо через API нет — правка прямо в базе сервера теста
export function legacyLetter(baseURL, id) {
  const db = new Database(e2eDbPath(new URL(baseURL).port));
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('UPDATE deal_communications SET conv_key=NULL,thread_key=NULL WHERE id=?').run(id);
  } finally {
    db.close();
  }
}
