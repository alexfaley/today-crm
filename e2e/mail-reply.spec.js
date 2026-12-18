// «Ответить» на письмо в ленте сделки: письмо старше истории окна (50 последних писем ящика),
// письмо без ключа разговора и «Ответить всем» с правкой «Копии». Подключения почты — через
// API настроек, письма — по ключу подключения (e2e/comms-bridge.js mailBox); тесты идут по одному на сервер (commsTest)
import { commsTest as test, expect, openMail } from './fixtures.js';
import { cleanBridges, dealWithMail, legacyLetter, mailBox } from './comms-bridge.js';

test.afterEach(async ({ api }) => cleanBridges(api));

const chat = (page, deal) => page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
const outgoing = async (api, deal, subject) =>
  (await api.deal(deal.id)).communications.find(
    item => item.kind === 'email' && item.direction === 'outgoing' && item.subject === subject,
  );

test('«Ответить» на письмо старше 50 писем истории окна: черновик на это письмо, ответ уходит', async ({
  page,
  api,
  request,
}) => {
  test.setTimeout(60_000);
  const box = await mailBox(api, request);
  const { deal, contact } = await dealWithMail(api);
  for (let k = 1; k <= 55; k += 1) {
    const n = String(k).padStart(3, '0');
    await box.letter({ from: contact.email, subject: `Письмо ${n}`, text: `Текст письма №${n}` });
  }
  // письма прочитаны: окно встаёт вниз, к последним, и раньше 50 последних само не дочитывает
  const [conversation] = (await api.get(`/api/deals/${deal.id}/conversations`)).conversations;
  await api.post(`/api/deals/${deal.id}/conversations/${encodeURIComponent(conversation.thread)}/seen`, {});
  await page.goto(`/deals/${deal.id}`);
  // карточка несёт 30 последних записей ленты, ранние — по кнопке
  await page.getByRole('button', { name: 'Показать более ранние звонки и сообщения' }).click();
  const oldest = page.locator('.comms-mail', { hasText: 'Текст письма №001' });
  await expect(oldest).toBeVisible();
  await openMail(oldest);
  await oldest.getByRole('button', { name: 'Ответить', exact: true }).click();

  const win = chat(page, deal);
  await expect(win).toBeVisible();
  await expect(win.getByRole('tab', { selected: true })).toContainText('Почта');
  // в истории окна только 50 последних писем: «Письмо 001» там нет, черновик всё равно на него
  await expect(win.locator('.chatw-row', { hasText: 'Текст письма №055' })).toBeAttached();
  await expect(win.locator('.chatw-row', { hasText: 'Текст письма №001' })).toHaveCount(0);
  await expect(win.getByLabel('Тема')).toHaveValue('Re: Письмо 001');
  await expect(win.getByLabel('Кому')).toHaveValue(contact.email);
  await win.getByRole('textbox', { name: 'Сообщение' }).fill('Отвечаю на самое первое письмо');
  await win.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');
  await expect
    .poll(() => outgoing(api, deal, 'Re: Письмо 001').then(row => row?.mail?.to?.[0]?.address))
    .toBe(contact.email);
});

test('«Ответить» на письмо без ключа разговора: черновик «Re:» отправителю, ответ заводит разговор ящика', async ({
  page,
  api,
  request,
  baseURL,
}) => {
  const box = await mailBox(api, request);
  const { deal, contact } = await dealWithMail(api);
  const saved = await box.letter({
    from: contact.email,
    subject: 'Счёт за ноябрь',
    text: 'Пришлите, пожалуйста, счёт.',
  });
  legacyLetter(baseURL, saved.id);
  const [letter] = (await api.deal(deal.id)).communications.filter(item => item.kind === 'email');
  expect(letter.thread).toBeUndefined();
  // у сделки нет ни одного разговора: окну не на что встать, кроме черновика ответа
  expect((await api.get(`/api/deals/${deal.id}/conversations`)).conversations).toEqual([]);

  await page.goto(`/deals/${deal.id}`);
  const incoming = await openMail(page.locator('.comms-mail', { hasText: 'Пришлите, пожалуйста, счёт.' }));
  await incoming.getByRole('button', { name: 'Ответить', exact: true }).click();
  const win = chat(page, deal);
  await expect(win.getByLabel('Тема')).toHaveValue('Re: Счёт за ноябрь');
  await expect(win.getByLabel('Кому')).toHaveValue(contact.email);
  await expect(win.getByText('В сделке ещё нет переписки')).toHaveCount(0);
  await win.getByRole('textbox', { name: 'Сообщение' }).fill('Счёт во вложении.');
  await win.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');
  await expect.poll(() => outgoing(api, deal, 'Re: Счёт за ноябрь')).toBeTruthy();
  const sent = await outgoing(api, deal, 'Re: Счёт за ноябрь');
  expect(sent.mail.from.address).toBe(box.address);
  expect(sent.thread).toBeTruthy();
  // окно перешло на новый разговор ящика: письмо в истории, «пишем с» — ящик письма
  await expect(win.locator('.chatw-row .comms-mail-card.is-out')).toContainText('Счёт во вложении.');
  await expect(win.locator('.chatw-who')).toContainText(`пишем с ${box.address}`);
});

test('«Ответить всем» с правкой «Копии»: адрес из этой переписки уходит, чужой — понятная ошибка', async ({
  page,
  api,
  request,
}) => {
  const box = await mailBox(api, request);
  const { deal, contact } = await dealWithMail(api);
  const tag = box.address.split('@')[0];
  const buh = `buh-${tag}@kedr-demo.test`;
  const director = `director-${tag}@kedr-demo.test`;
  const root = await box.letter({ from: contact.email, cc: [buh], subject: 'Смета', text: 'Смета во вложении.' });
  await box.letter({
    from: contact.email,
    cc: [director],
    subject: 'Re: Смета',
    text: 'Директор согласовал.',
    in_reply_to: root.message_id,
    references: [root.message_id],
  });

  await page.goto(`/deals/${deal.id}`);
  await (
    await openMail(page.locator('.comms-mail', { hasText: 'Директор согласовал.' }))
  )
    .getByRole('button', { name: 'Ответить всем' })
    .click();
  const win = chat(page, deal);
  await expect(win.getByLabel('Копия')).toHaveValue(director);
  // бухгалтер был в первом письме переписки: его можно вернуть в копию руками
  await win.getByLabel('Копия').fill(`${director}, ${buh}`);
  await win.getByRole('textbox', { name: 'Сообщение' }).fill('Спасибо, запускаем.');
  await win.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');
  await expect
    .poll(async () => (await outgoing(api, deal, 'Re: Смета'))?.mail.cc.map(item => item.address).sort())
    .toEqual([buh, director].sort());

  await (
    await openMail(page.locator('.comms-mail', { hasText: 'Директор согласовал.' }))
  )
    .getByRole('button', { name: 'Ответить всем' })
    .click();
  await win.getByLabel('Копия').fill(`${director}, outsider-${tag}@else.test`);
  await win.getByRole('textbox', { name: 'Сообщение' }).fill('Ещё раз.');
  await win.getByRole('textbox', { name: 'Сообщение' }).press('ControlOrMeta+Enter');
  await expect(
    page.getByText(`Адрес outsider-${tag}@else.test не из этой сделки и не из этой переписки`),
  ).toBeVisible();
  // текст остался в поле: можно поправить адрес и отправить снова
  await expect(win.getByRole('textbox', { name: 'Сообщение' })).toHaveValue('Ещё раз.');
});
