import { commsTest as test, expect, uniqueName } from './fixtures.js';
import { bridge, cleanBridges, dealWithContact } from './comms-bridge.js';

test.afterEach(async ({ api }) => cleanBridges(api));

test('Диалоги: поиск, шаблон в двух окнах, тег и продажа одной правкой', async ({ api, page, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Кофемашины');
  await service.message({ peer: phone.input, deal_id: deal.id, contact_id: contact.id, text: 'Хочу купить' });
  const won = (await api.stages()).find(stage => stage.kind === 'won');
  const user = await api.get('/api/me');
  const name = uniqueName('Приветствие');
  const text = 'Здравствуйте, {имя}! Я {менеджер}. Обсудим {сделка}?';
  const filled = `Здравствуйте, ${contact.name}! Я ${user.name}. Обсудим ${deal.name}?`;
  const writes = [];
  page.on('request', req => {
    if (req.method() === 'PATCH' && req.url().endsWith('/api/deals/' + deal.id)) writes.push(req.postDataJSON());
    if (req.method() === 'POST' && req.url().endsWith('/messages')) writes.push('отправлено');
  });
  const button = label => page.getByRole('button', { name: label, exact: true });
  await page.goto('/settings');
  await button('Данные').click();
  await button('Шаблоны сообщений').click();
  await button('Добавить шаблон').click();
  await page.getByLabel('Название', { exact: true }).fill(name);
  await page.getByLabel('Текст сообщения', { exact: true }).fill(text);
  await button('Сохранить').click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  const template = (await api.get('/api/message-templates')).find(row => row.name === name);
  try {
    await page.goto('/chats');
    const search = page.getByRole('searchbox', { name: 'Поиск диалогов' });
    await search.fill('Неттакойсделки');
    await expect(page.getByText('Таких диалогов нет')).toBeVisible();
    await search.fill('Кофемаш');
    await page.locator('.dialogs-row').filter({ hasText: contact.name }).click();
    const insert = async () => {
      await button('Шаблоны').click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      await page.locator('.chatw-input').fill('Черновик');
      await button('Шаблоны').click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
      if (process.env.CHAT_SHOTS) {
        const mode = page.url().endsWith('/chats') ? 'dialogs' : 'floating';
        await page.screenshot({ path: `${process.env.CHAT_SHOTS}/${mode}.png` });
      }
      await page.getByText(name, { exact: true }).click();
      await expect(page.locator('.chatw-input')).toHaveValue('Черновик\n' + filled);
      await page.locator('.chatw-input').fill('');
    };
    await insert();
    await button('Добавить тег').click();
    await page.getByLabel('Новый тег').fill('опт');
    await page.getByLabel('Новый тег').press('Enter');
    await expect.poll(async () => (await api.deal(deal.id)).tags).toBe('опт');
    await button('Зафиксировать продажу').click();
    await page.getByLabel(/Сумма продажи/).fill('3500');
    await button('Сохранить продажу').click();
    await expect(page.locator('.dialogs-card select').first()).toHaveValue(String(won.id));
    expect(await api.deal(deal.id)).toMatchObject({ price: 3500, stage_id: won.id, tags: 'опт' });
    await page.goto('/deals/' + deal.id);
    await button('Открыть чат').click();
    await insert();
    expect(writes).toEqual([{ tags: 'опт' }, { price: 3500, stage_id: won.id }]);
  } finally {
    await api.call('DELETE', '/api/settings/message-templates/' + template.id);
  }
});

test('Диалоги: ссылка из Telegram открывает нужный канал на узком экране', async ({ api, page, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат в Telegram');
  const text = uniqueName('Сообщение из Telegram');
  await service.message({ channel: 'telegram', peer: phone.input, deal_id: deal.id, contact_id: contact.id, text });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chats?channel=telegram');
  await expect(
    page.getByRole('group', { name: 'Аккаунт мессенджера' }).getByRole('button', { pressed: true }),
  ).toHaveAttribute('value', 'telegram');
  await page.locator('.dialogs-row').filter({ hasText: text }).click();
  await expect(page.locator('.dialogs-chat')).toContainText(text);
  await expect(page.locator('.dialogs-chat .dialog-identity')).toContainText('Аккаунт диалога');
  await expect(page.locator('.dialogs-list')).not.toBeVisible();
  await page.locator('.dialogs-back').click();
  await expect(page.locator('.dialogs-list')).toBeVisible();
});

test('Диалог заявки занимает всю колонку и показывает только переписку с выбранным клиентом', async ({
  api,
  page,
  request,
}) => {
  const service = await bridge(api, request);
  const peer = uniqueName('tg-user');
  const peer_name = uniqueName('Светлана');
  const text = 'Когда будет готов заказ?';
  await service.message({ channel: 'telegram', peer, peer_name, text });
  await service.message({
    channel: 'telegram',
    peer,
    peer_name,
    text: 'Отправим заказ завтра после обеда.',
    direction: 'outgoing',
  });
  await page.setViewportSize({ width: 1366, height: 850 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/chats');
  await page.locator('.dialogs-row').filter({ hasText: peer_name }).click();
  const panel = page.locator('.dialogs-lead');
  await expect(panel.getByText(text)).toBeVisible();
  await expect(panel.locator('.dialog-identity')).toContainText('Аккаунт диалога');
  await expect(panel.locator('.comms-bubble')).toHaveCount(2);
  await expect(panel.locator('.comms-window-head,.inbox-comms')).toHaveCount(0);
  await expect(panel.getByText(/примите заявку в сделку/)).toHaveCount(0);
  await expect(panel.getByRole('textbox', { name: 'Сообщение' })).toBeVisible();
  const box = await panel.locator('.comms-window-body').boundingBox();
  expect(box.height).toBeGreaterThan(560);
  expect(box.width).toBeGreaterThan(780);
  await expect(panel.locator('.comms-text').first()).toHaveCSS('font-size', '16px');
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/lead.png', scale: 'css' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel.getByText(text)).toBeInViewport();
  await expect(panel.getByRole('button', { name: 'Открыть заявку' })).toBeInViewport();
  await page.locator('.dialogs-back').click();
  await expect(page.locator('.dialogs-list')).toBeVisible();
});

test('Длинная заявка открывает последние сообщения и догружает предыдущие без дублей', async ({ page }) => {
  const thread = 'test-thread';
  const rows = Array.from({ length: 132 }, (_, i) => ({
    id: i + 1,
    source: 'integration',
    channel: 'telegram',
    kind: 'message',
    thread: i === 90 ? 'different-thread' : thread,
    created_at: '2026-01-05 10:00:00',
    direction: 'incoming',
    body: 'Сообщение ' + (i + 1),
  }));
  await page.route('**/api/me', async route => {
    const response = await route.fetch();
    const me = await response.json();
    await route.fulfill({ response, json: { ...me, chats: true, telegram_portal: true } });
  });
  await page.route('**/api/chats?*', route =>
    route.fulfill({
      json: [
        {
          id: '-1:' + thread,
          thread,
          lead_id: 1,
          channel: 'telegram',
          last_id: 132,
          name: 'Марина',
          last_text: 'Сообщение 132',
          last_at: '2026-01-05 10:00:00',
        },
      ],
    }),
  );
  await page.route('**/api/inbox/1/communications?*', route => {
    const search = new URL(route.request().url()).searchParams;
    const start = Number(search.get('offset'));
    return route.fulfill({
      json: rows.slice(start, start + Number(search.get('limit'))),
      headers: { 'X-Total-Count': String(rows.length) },
    });
  });
  const calls = [];
  await page.route('**/telegram/', route => {
    calls.push(route.request().method());
    return route.fulfill({ json: [] });
  });
  await page.goto('/chats');
  await page.locator('.dialogs-row').click();
  const chat = page.locator('.dialogs-lead');
  await expect(chat.getByText('Сообщение 132', { exact: true })).toBeInViewport();
  await expect(chat.locator('.comms-bubble')).toHaveCount(99);
  await chat.getByRole('button', { name: '↑ раньше' }).click();
  await expect(chat.locator('.comms-bubble')).toHaveCount(131);
  await expect(chat.getByText('Сообщение 91', { exact: true })).toHaveCount(0);
  await expect(page.locator('.tg-history,.tg-batch')).toHaveCount(0);
  expect(calls).toEqual([]);
});

test('Заявка: прочтение только открытого диалога в видимой вкладке, отметка остаётся после перезагрузки', async ({
  api,
  page,
  request,
}) => {
  const service = await bridge(api, request);
  const a = uniqueName('Первая'),
    b = uniqueName('Вторая');
  const message = (peer, peer_name) =>
    service.message({ channel: 'telegram', peer, peer_name, text: 'Проверяем счётчик' });
  const peer = uniqueName('telegram');
  await message(peer, a);
  await message(peer, a);
  await message(uniqueName('telegram'), b);
  const marks = [];
  page.on('request', req => {
    if (req.url().includes('/inbox/') && req.url().endsWith('/seen')) marks.push(req.postDataJSON());
  });
  await page.goto('/chats');
  const left = page.locator('.dialogs-row').filter({ hasText: a });
  const other = page.locator('.dialogs-row').filter({ hasText: b });
  await expect(left.locator('.dialogs-badge')).toHaveText('2');
  await expect(other.locator('.dialogs-badge')).toHaveText('1');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await left.click();
  await expect(page.locator('.dialogs-chat .comms-bubble')).toHaveCount(2);
  await expect(left.locator('.dialogs-badge')).toHaveText('2');
  expect(marks).toHaveLength(0);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(left.locator('.dialogs-badge')).toHaveCount(0);
  await expect(other.locator('.dialogs-badge')).toHaveText('1');
  expect(marks).toHaveLength(1);
  expect(marks[0].through_id).toBeGreaterThan(0);
  await page.reload();
  await expect(left).toBeVisible();
  await expect(left.locator('.dialogs-badge')).toHaveCount(0);
  await expect(other.locator('.dialogs-badge')).toHaveText('1');
  await page.getByRole('tab', { name: 'Без ответа' }).click();
  await expect(left).toBeVisible();
});

test('Telegram без заявки: ответ в диалоге, ручная заявка, продолжение в широком окне', async ({
  api,
  page,
  request,
}) => {
  const service = await bridge(api, request);
  const peer_name = 'Ирина Волкова';
  const chat = await service.message({
    channel: 'telegram',
    peer: 'tg@400.700',
    peer_name,
    text: 'Подскажите, когда можно получить заказ?',
  });
  expect(chat.chat_id).toBeTruthy();
  expect(chat.inbox_lead_id).toBeUndefined();
  await service.message({
    channel: 'telegram',
    peer: 'tg@400.s701',
    peer_name: 'Группа · Доставка',
    text: 'Антон · Добрый день!',
  });
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/chats');
  const open = name => page.locator('.dialogs-row').filter({ hasText: name }).first().click();
  await open(peer_name);
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  const create = page.getByRole('button', { name: 'Создать заявку', exact: true });
  await expect(create).toBeVisible();
  await input.fill('Завтра с десяти утра.');
  await open('Группа · Доставка');
  await expect(input).toHaveValue('');
  await expect(page.getByText('Ответ увидят все участники группы.')).toBeVisible();
  await open(peer_name);
  await expect(input).toHaveValue('Завтра с десяти утра.');
  await input.press('Enter');
  await expect(page.getByText('Завтра с десяти утра.', { exact: true })).toBeVisible();
  await expect(create).toBeVisible();
  await expect(page.locator('.dialogs-row.is-open .dialogs-badge')).toHaveCount(0);
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/direct.png' });
  await create.click();
  await page.getByRole('button', { name: 'Открыть заявку' }).click();
  const pane = page.locator('.inbox-comms');
  await expect(pane).toContainText('Завтра с десяти утра.');
  expect((await pane.boundingBox()).width).toBeGreaterThan(600);
  expect((await input.boundingBox()).width).toBeGreaterThan(440);
  await input.fill('Оставить заказ на стойке выдачи?');
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/inbox-direct.png' });
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(pane).toContainText('Оставить заказ на стойке выдачи?');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(input).toBeInViewport();
  expect((await pane.boundingBox()).width).toBeGreaterThan(345);
  expect((await input.boundingBox()).width).toBeGreaterThan(275);
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/phone-direct.png' });
});
