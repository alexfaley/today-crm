// Окно чата: окно
// справа, как быстрое окно сделки, вкладки разговоров, «+», история с разделителем «N новых», ответ со скриншотом
// из буфера и перетащенным файлом, черновики, свёрнутые плашки, счётчик на карточке воронки. Мостик — сам тест
// (e2e/comms-bridge.js), тесты идут по одному на сервер (commsTest). CHAT_SHOTS=<папка> — снимки для владельца продукта
import { commsTest as test, expect, uniqueName, uniquePhone } from './fixtures.js';
import { bridge, cleanBridges, dealWithContact } from './comms-bridge.js';
import { card, WIDE } from './board.js';

test.afterEach(async ({ api }) => cleanBridges(api));

const SHOTS = process.env.CHAT_SHOTS;
const ago = hours => new Date(Date.now() - hours * 36e5).toISOString();
const chatWindow = (page, deal) => page.getByRole('dialog', { name: `Чат сделки ${deal.name}` });
const plaques = page => page.getByRole('list', { name: 'Свёрнутые переписки' }).getByRole('listitem');
const firstName = name => name.split(/\s+/)[0];
// openChat из любого места CRM (src/chat-open.js): лента, значки у контакта, быстрое окно, карточка. Пока приложение
// загружается, событие некому принять: повторяем, пока не откроется окно
const dispatchOpen = (page, detail) =>
  page.evaluate(detail => window.dispatchEvent(new CustomEvent('today-crm:open-chat', { detail })), {
    deal_id: null,
    contact_id: null,
    channel: null,
    thread: null,
    back: null,
    ...detail,
  });
const openChat = (page, detail, deal) =>
  expect(async () => {
    await dispatchOpen(page, detail);
    await expect(page.getByRole('dialog', { name: /^Чат сделки/ })).toBeVisible({ timeout: 1000 });
    if (deal) await expect(chatWindow(page, deal)).toBeVisible({ timeout: 1000 });
  }).toPass();
// 1×1 PNG: «скриншот» для вставки
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const pasteInto = (locator, data = PNG) =>
  locator.evaluate((el, data) => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, data);

test('«Открыть чат» в ленте открывает окно на том же разговоре', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат из ленты');
  const nick = '@' + uniqueName('oleg').replace(/\s/g, '_');
  await service.message({ peer: phone.input, text: 'Пришлите, пожалуйста, КП', sent_at: ago(3), deal_id: deal.id });
  await service.message({ channel: 'telegram', peer: nick, text: 'КП посмотрел', sent_at: ago(2), deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  const thread = page.locator('.comms-window', { hasText: nick });
  await thread.getByRole('button', { name: 'Открыть чат' }).click();
  const win = chatWindow(page, deal);
  await expect(win).toBeVisible();
  await expect(win.getByRole('tab', { selected: true })).toContainText(nick);
  await expect(win.locator('.comms-text')).toHaveText(['КП посмотрел']);
  // вкладка WhatsApp — разговор контакта
  await win.getByRole('tab', { name: new RegExp(firstName(contact.name)) }).click();
  await expect(win.locator('.comms-text')).toHaveText(['Пришлите, пожалуйста, КП']);
  await expect(win.locator('.chatw-who')).toContainText(contact.name);
  await expect(win.locator('.chatw-who')).toContainText(`пишем через «${service.chatLink.name}»`);
  if (SHOTS) {
    await win.screenshot({ path: `${SHOTS}/chat-panel.png` });
    await page.evaluate(() => (document.documentElement.dataset.theme = 'graphite'));
    await win.screenshot({ path: `${SHOTS}/chat-panel-dark.png` });
  }
});

test('значок WhatsApp у контакта — окно на переписке контакта, значок подсвечен', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат от контакта');
  await service.message({ peer: phone.input, text: 'Добрый день', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  const icon = page.getByRole('button', { name: `WhatsApp: ${contact.name}` });
  await expect(icon).toHaveAttribute('aria-pressed', 'false');
  await icon.click();
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Добрый день']);
  await expect(icon).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: `Telegram: ${contact.name}` })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await win.getByRole('button', { name: 'Закрыть чат' }).click();
  await expect(win).toHaveCount(0);
  await expect(icon).toHaveAttribute('aria-pressed', 'false');
});

test('«Написать» в быстром окне — окно на его месте, «← Быстрое окно» возвращает', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api, 'Чат из быстрого окна');
  await service.message({ peer: phone.input, text: 'Когда пришлёте договор?', deal_id: deal.id });
  await api.post('/api/tasks', { title: 'Отправить договор', deal_id: deal.id, due_at: ago(-3) });
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  await card(page, deal.name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${deal.name}` });
  await panel.getByRole('button', { name: 'Написать' }).click();
  await panel.getByRole('menu', { name: 'Написать' }).getByRole('menuitem', { name: 'WhatsApp — в CRM' }).click();
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Когда пришлёте договор?']);
  await expect(panel).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/chat-from-quick.png` });
  await win.getByRole('button', { name: 'Быстрое окно' }).click();
  await expect(win).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: `Панель сделки ${deal.name}` })).toBeVisible();
});

test('окно открыто на разделителе «N новых», при прокрутке вверх подгружаются прежние', async ({
  page,
  api,
  request,
}) => {
  test.setTimeout(60_000);
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат с новыми');
  for (let n = 1; n <= 60; n++) await service.message({ peer: phone.input, text: `Старое ${n}`, deal_id: deal.id });
  // ответ из CRM гасит новые разговора: дальше новые — только три последних
  await api.post(`/api/deals/${deal.id}/messages`, { channel: 'whatsapp', contact_id: contact.id, text: 'Ответили' });
  for (let n = 1; n <= 3; n++) await service.message({ peer: phone.input, text: `Новое ${n}`, deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const rows = win.locator('.chatw-row');
  await expect(rows).toHaveCount(50);
  const divider = win.locator('.chatw-new');
  await expect(divider).toHaveText('3 новых');
  await expect(divider).toBeInViewport();
  await expect(win.locator('.chatw-row', { has: page.locator('.chatw-new') }).locator('.comms-text')).toHaveText(
    'Новое 1',
  );
  // наверх — следующая страница, читаемое место не прыгает
  await win.locator('.chatw-body').evaluate(el => (el.scrollTop = 0));
  await expect(rows).toHaveCount(64);
  await expect(rows.first().locator('.comms-text')).toHaveText('Старое 1');
  expect(await win.locator('.chatw-body').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  // окно открыто — новые погашены на сервере
  await expect.poll(async () => (await api.get(`/api/deals/${deal.id}/conversations`)).conversations[0].unseen).toBe(0);
});

test('Enter отправляет, Shift+Enter переносит строку', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат Enter');
  await service.message({ peer: phone.input, text: 'Жду ответа', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  await input.click();
  await input.pressSequentially('Строка 1');
  await input.press('Shift+Enter');
  await input.pressSequentially('Строка 2');
  await expect(input).toHaveValue('Строка 1\nСтрока 2');
  await input.press('Enter');
  await expect(win.locator('.comms-bubble.is-out .comms-text')).toHaveText('Строка 1\nСтрока 2');
  await expect(input).toHaveValue('');
  const sent = (await api.deal(deal.id)).communications.find(row => row.direction === 'outgoing');
  expect(sent).toMatchObject({ body: 'Строка 1\nСтрока 2', channel: 'whatsapp' });
});

test('вставка картинки из буфера (Cmd+V) даёт плашку с превью, уходит фото с подписью', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат скриншот');
  await service.message({ peer: phone.input, text: 'Пришлите скрин ошибки', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  await pasteInto(input);
  const chip = win.locator('.chatw-file');
  await expect(chip).toHaveCount(1);
  await expect(chip.locator('img')).toHaveCount(1);
  await expect(chip).toContainText(/Скриншот \d\d:\d\d\.png/);
  await expect(chip).toContainText('из буфера');
  await input.fill('Вот экран с ошибкой');
  if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-paste.png` });
  await input.press('Enter');
  const bubble = win.locator('.comms-bubble.is-out');
  await expect(bubble.locator('.comms-text')).toHaveText('Вот экран с ошибкой');
  await expect(bubble.locator('.attachment-thumb')).toHaveCount(1);
  await expect(chip).toHaveCount(0);
  const sent = (await api.deal(deal.id)).communications.find(row => row.direction === 'outgoing');
  expect(sent.attachments.map(file => file.mime_type)).toEqual(['image/png']);
});

test('перетаскивание файла — рамка и плашка', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат перетаскивание');
  await service.message({ peer: phone.input, text: 'Пришлите договор', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Пришлите договор']);
  const drag = type =>
    win.evaluate(
      (el, [kind, data]) => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], 'договор.pdf', { type: 'application/pdf' }));
        el.dispatchEvent(new DragEvent(kind, { dataTransfer: transfer, bubbles: true, cancelable: true }));
      },
      [type, PNG],
    );
  await drag('dragenter');
  await drag('dragover');
  const frame = win.locator('.chatw-drop');
  await expect(frame).toContainText('Отпустите, чтобы прикрепить');
  await expect(frame).toContainText('файлы до 15 МБ');
  if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-drop.png` });
  await drag('drop');
  await expect(frame).toHaveCount(0);
  await expect(win.locator('.chatw-file')).toContainText('договор.pdf');
  await expect(win.locator('.chatw-file img')).toHaveCount(0);
  await pasteInto(win.getByRole('textbox', { name: 'Сообщение' }));
  await expect(win.locator('.chatw-file')).toHaveCount(2);
  if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-files.png` });
});

test('черновик переживает смену вкладки, сворачивание и переход на другую страницу', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат черновик');
  const nick = '@' + uniqueName('anna').replace(/\s/g, '_');
  await service.message({ peer: phone.input, text: 'Добрый день', deal_id: deal.id });
  await service.message({ channel: 'telegram', peer: nick, text: 'Привет из Telegram', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  await expect(win.locator('.comms-text')).toHaveText(['Добрый день']);
  await input.fill('Черновик для WhatsApp');
  await win.getByRole('tab', { name: new RegExp(nick) }).click();
  await expect(win.locator('.comms-text')).toHaveText(['Привет из Telegram']);
  await expect(input).toHaveValue('');
  await win.getByRole('tab', { name: new RegExp(firstName(contact.name)) }).click();
  await expect(input).toHaveValue('Черновик для WhatsApp');
  await win.getByRole('button', { name: 'Свернуть' }).click();
  await expect(win).toHaveCount(0);
  await page.goto('/deals');
  await expect(plaques(page)).toHaveCount(1);
  await plaques(page)
    .getByRole('button', { name: /^Открыть переписку/ })
    .click();
  await expect(chatWindow(page, deal).getByRole('textbox', { name: 'Сообщение' })).toHaveValue('Черновик для WhatsApp');
});

test('свёрнутое окно — плашка на /deals со счётчиком, щелчок разворачивает; новые приходят ждущим запросом', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат плашка');
  await service.message({ peer: phone.input, text: 'Есть вопрос', sent_at: ago(0.1), deal_id: deal.id });
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  // на карточке: «1 · ждёт ответа N мин», щелчок — окно чата
  const badge = card(page, deal.name).getByRole('button', { name: /^Новых сообщений: 1, ждёт ответа \d+ мин/ });
  await expect(badge).toContainText(/1ждёт ответа \d+ мин/);
  if (SHOTS) await card(page, deal.name).screenshot({ path: `${SHOTS}/chat-card-badge.png` });
  await badge.click();
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Есть вопрос']);
  // запросы окна: после открытия (и отметки «прочитано») по таймеру ничего не перечитывается
  await page.waitForTimeout(2000);
  const reads = [];
  page.on('request', req => {
    if (/\/communications\?|\/conversations$|\/comms\/wait/.test(req.url())) reads.push(req.url());
  });
  await page.waitForTimeout(4000);
  expect(reads.filter(url => !url.includes('/comms/wait'))).toEqual([]);
  expect(reads.filter(url => url.includes('/comms/wait')).length).toBeLessThanOrEqual(2);
  // новое сообщение приходит в открытое окно ответом ждущего запроса
  await service.message({ peer: phone.input, text: 'И ещё одно', deal_id: deal.id });
  await expect(win.locator('.comms-text')).toHaveText(['Есть вопрос', 'И ещё одно']);
  await win.getByRole('button', { name: 'Свернуть' }).click();
  const plaque = plaques(page);
  await expect(plaque).toHaveCount(1);
  await expect(plaque).toContainText(contact.name);
  await expect(plaque).toContainText(deal.name);
  // пока окно свёрнуто, клиент пишет: счётчик на плашке
  await service.message({ peer: phone.input, text: 'Ответьте, пожалуйста', deal_id: deal.id });
  await expect(plaque.locator('.chat-plaque-count')).toHaveText('1');
  await expect(plaque).toContainText('Ответьте, пожалуйста');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/chat-dock.png` });
  await plaque.getByRole('button', { name: /^Открыть переписку/ }).click();
  await expect(win.locator('.comms-text')).toHaveText(['Есть вопрос', 'И ещё одно', 'Ответьте, пожалуйста']);
  await expect(plaques(page)).toHaveCount(0);
});

test('четвёртая плашка закрывает самую старую', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const items = [];
  for (let n = 1; n <= 4; n++) {
    const item = await dealWithContact(api, `Чат плашки ${n}`);
    await service.message({ peer: item.phone.input, text: `Сообщение ${n}`, deal_id: item.deal.id });
    items.push(item);
  }
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  for (const { deal } of items) {
    await openChat(page, { deal_id: deal.id }, deal);
    await expect(chatWindow(page, deal).locator('.comms-text')).toHaveText([/^Сообщение/]);
  }
  await chatWindow(page, items[3].deal).getByRole('button', { name: 'Свернуть' }).click();
  await expect(plaques(page)).toHaveCount(3);
  for (const [index, { contact }] of [items[3], items[2], items[1]].entries())
    await expect(plaques(page).nth(index)).toContainText(contact.name);
  await expect(plaques(page).filter({ hasText: items[0].contact.name })).toHaveCount(0);
  // «×» закрывает плашку
  await plaques(page).first().getByRole('button', { name: 'Закрыть плашку' }).click();
  await expect(plaques(page)).toHaveCount(2);
});

test('новая переписка из «+»: пустое окно, номер и подключение отправителя', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат новый');
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id });
  const win = chatWindow(page, deal);
  await expect(win.locator('.chatw-empty')).toContainText('В сделке ещё нет переписки');
  await win.getByRole('button', { name: 'Новая переписка' }).click();
  const menu = win.getByRole('menu', { name: 'Новая переписка' });
  await expect(menu).toContainText(contact.name);
  await expect(menu.getByRole('menuitem', { name: /WhatsApp/ })).toContainText('начать переписку');
  if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-new-menu.png` });
  await menu.getByRole('menuitem', { name: /WhatsApp/ }).click();
  const empty = win.locator('.chatw-empty');
  await expect(empty).toContainText('Переписки в WhatsApp ещё нет');
  await expect(empty).toContainText(`Первое сообщение уйдёт через «${service.chatLink.name}»`);
  await expect(win.locator('.chatw-who')).toContainText(phone.shown);
  if (SHOTS) await win.screenshot({ path: `${SHOTS}/chat-new-empty.png` });
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  await input.fill('Добрый день! Это Павел из today');
  await input.press('Enter');
  await expect(win.locator('.comms-bubble.is-out .comms-text')).toHaveText('Добрый день! Это Павел из today');
  await expect(win.getByRole('tab', { selected: true })).toContainText(firstName(contact.name));
  await expect(win.locator('.chatw-empty')).toHaveCount(0);
});

test('без deals.edit поля ответа нет, история читается', async ({ api, request, browser }) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api, 'Чат без правки');
  await service.message({ peer: phone.input, text: 'Только почитать', deal_id: deal.id });
  const role = await api.post('/api/roles', {
    name: uniqueName('Наблюдатель'),
    kind: 'staff',
    rights: ['see.notes', 'see.contact_details'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  const email = `chat-read-${Date.now().toString(36)}${process.pid}@example.test`;
  await api.post('/api/users', {
    name: uniqueName('Наблюдатель'),
    email,
    password: 'chat-read-password',
    role_id: role.id,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  expect((await page.request.post('/api/login', { data: { email, password: 'chat-read-password' } })).ok()).toBe(true);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.comms-window').getByRole('button', { name: 'Открыть чат' }).click();
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Только почитать']);
  await expect(win.getByRole('textbox', { name: 'Сообщение' })).toHaveCount(0);
  await expect(win.getByRole('button', { name: 'Новая переписка' })).toHaveCount(0);
  await context.close();
});

test('скриншот 6 МБ уходит сжатым до 1 МБ и 2560 px', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат большой скриншот');
  await service.message({ peer: phone.input, text: 'Покажите экран', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  // PNG 3200×1800 с шумом: около 6 МБ, как скриншот экрана Retina
  const size = await input.evaluate(async el => {
    const canvas = document.createElement('canvas');
    canvas.width = 3200;
    canvas.height = 1800;
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 3200, 1800);
    const noise = context.createImageData(1500, 1400);
    for (let at = 0; at < noise.data.length; at += 65536) crypto.getRandomValues(noise.data.subarray(at, at + 65536));
    for (let i = 3; i < noise.data.length; i += 4) noise.data[i] = 255;
    context.putImageData(noise, 100, 100);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    return blob.size;
  });
  expect(size).toBeGreaterThan(5 * 1024 * 1024);
  const chip = win.locator('.chatw-file');
  await expect(chip).toContainText(/Скриншот \d\d:\d\d\.jpg/);
  const dims = await chip.locator('img').evaluate(async img => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  });
  expect(Math.max(...dims)).toBeLessThanOrEqual(2560);
  // до 1 МБ: размер в килобайтах (src/ChatWindow.jsx sizeText)
  await expect(chip).toContainText(/(\d+ КБ|1 МБ) · из буфера/);
  await input.press('Enter');
  await expect(win.locator('.comms-bubble.is-out .attachment-thumb')).toHaveCount(1);
  const sent = (await api.deal(deal.id)).communications.find(row => row.direction === 'outgoing');
  expect(sent.attachments).toHaveLength(1);
  // сервер пересохраняет картинку сам (server/image-clean.js): размер у него свой, формат — JPEG
  expect(sent.attachments[0].mime_type).toBe('image/jpeg');
});

test('окно с 1000 загруженных сообщений держит в разметке только видимые', async ({ page, api, request }) => {
  test.setTimeout(110_000);
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат длинный');
  for (let start = 1; start <= 1000; start += 50)
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        service.message({
          peer: phone.input,
          text: `Сообщение ${start + i}`,
          sent_at: new Date(Date.now() - (1001 - start - i) * 60_000).toISOString(),
          deal_id: deal.id,
        }),
      ),
    );
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
  const win = chatWindow(page, deal);
  const body = win.locator('.chatw-body');
  await expect(win.locator('.chatw-row').last().locator('.comms-text')).toHaveText('Сообщение 1000');
  // вверх, пока не дочитана вся переписка: страницы по 50, у верха окна — следующая
  const first = win.locator('.chatw-row').first().locator('.comms-text');
  await expect(async () => {
    await body.evaluate(el => (el.scrollTop = 0));
    await expect(first).toHaveText('Сообщение 1', { timeout: 500 });
  }).toPass({ timeout: 60_000 });
  // в разметке — видимые и запас, вместо остальных — пустое место той же высоты
  const shown = await win.locator('.chatw-row').count();
  expect(shown).toBeLessThan(100);
  expect(
    await win
      .locator('.chatw-space')
      .last()
      .evaluate(el => el.offsetHeight),
  ).toBeGreaterThan(10_000);
  // внизу — снова последние
  await body.evaluate(el => (el.scrollTop = el.scrollHeight));
  await expect(win.locator('.chatw-row').last().locator('.comms-text')).toHaveText('Сообщение 1000');
  expect(await win.locator('.chatw-row').count()).toBeLessThan(100);
});

test('гость окна не видит', async ({ api, request, browser }) => {
  test.skip(!(await api.get('/api/settings')).guests, 'приглашения выключены (TODAY_CRM_GUESTS)');
  const service = await bridge(api, request);
  const base = (await api.get('/api/roles')).find(r => r.builtin === 'guest');
  const role = await api.post('/api/roles', {
    copy_of: base.id,
    name: uniqueName('Гость чата'),
    rights: ['see.notes'],
  });
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Воронка гостя чата') });
  const [first] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const phone = uniquePhone();
  const contact = await api.post('/api/contacts', { name: uniqueName('Клиент гостя'), phone: phone.input });
  const name = uniqueName('Сделка гостя чата');
  const deal = { ...(await api.createDeal(name, first.id, { contact_id: contact.id })), name };
  await service.message({ peer: phone.input, text: 'Сообщение для гостя', deal_id: deal.id });
  const invite = await api.post('/api/invites', {
    role_id: role.id,
    pipeline_ids: [pipeline.id],
    access: { days: 14 },
  });
  const context = await browser.newContext({ viewport: WIDE });
  const page = await context.newPage();
  const accepted = await page.request.post(`/api/invite/${invite.token}`, {
    data: {
      name: uniqueName('Гость'),
      email: `chat-guest-${Date.now().toString(36)}${process.pid}@example.test`,
      password: 'chat-guest-password',
    },
  });
  expect(accepted.status(), await accepted.text()).toBe(201);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  await expect(card(page, name)).toBeVisible();
  await expect(card(page, name).locator('.card-chat')).toHaveCount(0);
  await page.goto(`/deals/${deal.id}`);
  await expect(page.locator('.comms-window')).toContainText('Сообщение для гостя');
  await expect(page.getByRole('button', { name: 'Открыть чат' })).toHaveCount(0);
  await dispatchOpen(page, { deal_id: deal.id });
  await page.waitForTimeout(500);
  await expect(page.getByRole('dialog', { name: /^Чат сделки/ })).toHaveCount(0);
  // сервер: «прочитано» гостю закрыто
  const conversations = await page.request.get(`/api/deals/${deal.id}/conversations`);
  expect(conversations.ok()).toBe(true);
  const thread = (await conversations.json()).conversations[0].thread;
  expect((await page.request.post(`/api/deals/${deal.id}/conversations/${thread}/seen`)).status()).toBe(403);
  await context.close();
});

test.describe('телефон', () => {
  test.use({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });

  test('телефон: окно на весь экран, поле над клавиатурой', async ({ page, api, request }) => {
    const service = await bridge(api, request);
    const { deal, contact, phone } = await dealWithContact(api, 'Чат на телефоне');
    await service.message({ peer: phone.input, text: 'Перезвоните после обеда', deal_id: deal.id });
    await page.goto(`/deals/${deal.id}`);
    await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' });
    const win = chatWindow(page, deal);
    await expect(win.locator('.comms-text')).toHaveText(['Перезвоните после обеда']);
    const box = await win.boundingBox();
    expect(box).toMatchObject({ x: 0, y: 0, width: 393 });
    expect(Math.round(box.height)).toBe(852);
    // окно по видимой части экрана (visualViewport): клавиатура поднимает поле ответа
    const input = win.getByRole('textbox', { name: 'Сообщение' });
    await expect(input).toBeInViewport();
    expect(await win.evaluate(el => el.style.height)).toBe(
      await page.evaluate(() => `${window.visualViewport.height}px`),
    );
    expect(await input.evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');
    await expect(plaques(page)).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-chat.png` });
    await win.getByRole('button', { name: 'Назад' }).click();
    await expect(win).toHaveCount(0);
  });
});

// --- разговоры без столбца conv_key ---

test('карточка контакта: значки мессенджеров со счётчиком новых открывают окно чата', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат с карточки контакта');
  await service.message({ peer: phone.input, text: 'Напишите мне', deal_id: deal.id });
  await service.message({ peer: phone.input, text: 'Жду', deal_id: deal.id });
  await page.setViewportSize(WIDE);
  await page.goto(`/contacts/${contact.id}`);
  const icon = page.getByRole('button', { name: `WhatsApp: ${contact.name}` });
  await expect(icon.locator('.comms-badge')).toHaveText('2');
  // переписки в Telegram нет: значок откроет новую в сделке контакта
  const telegram = page.getByRole('button', { name: `Telegram: ${contact.name}` });
  await expect(telegram).toBeVisible();
  await expect(telegram.locator('.comms-badge')).toHaveCount(0);
  if (SHOTS) await page.locator('.entity-quick-actions').screenshot({ path: `${SHOTS}/chat-contact-card.png` });
  await icon.click();
  const win = chatWindow(page, deal);
  await expect(win.locator('.comms-text')).toHaveText(['Напишите мне', 'Жду']);
  await expect(icon).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await api.get(`/api/contacts/${contact.id}`)).comms_chat[0].unseen).toBe(0);
});

test('Esc сворачивает окно и тогда, когда фокус вне окна', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат Esc');
  await service.message({ peer: phone.input, text: 'Здравствуйте', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' }, deal);
  const win = chatWindow(page, deal);
  // открытое окно получает фокус
  await expect(win).toBeFocused();
  // фокус ушёл со страницы окна: Esc всё равно сворачивает
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Escape');
  await expect(win).toHaveCount(0);
  await expect(plaques(page)).toHaveCount(1);
  // фокус в поле ввода другой части экрана: Esc остаётся полю, окно не сворачивается
  await plaques(page)
    .getByRole('button', { name: /^Открыть переписку/ })
    .click();
  await expect(win).toBeVisible();
  const outside = page.locator('input[type="text"], input:not([type]), textarea').filter({ visible: true }).first();
  await outside.focus();
  await page.keyboard.press('Escape');
  await expect(win).toBeVisible();
});

test('ошибка отправки: загруженный файл не грузится второй раз', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api, 'Чат повтор');
  await service.message({ peer: phone.input, text: 'Пришлите счёт', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  await openChat(page, { deal_id: deal.id, contact_id: contact.id, channel: 'whatsapp' }, deal);
  const win = chatWindow(page, deal);
  const input = win.getByRole('textbox', { name: 'Сообщение' });
  await pasteInto(input);
  await expect(win.locator('.chatw-file')).toHaveCount(1);
  const uploads = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/attachments\/deal\//.test(req.url())) uploads.push(req.url());
  });
  // первая отправка падает на сервере сообщений, файл к этому времени уже загружен
  let failNext = true;
  await page.route(`**/api/deals/${deal.id}/messages`, route => {
    if (!failNext) return route.continue();
    failNext = false;
    return route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"Сервис не ответил"}' });
  });
  await input.fill('Счёт во вложении');
  await input.press('Enter');
  await expect.poll(() => uploads.length).toBe(1);
  await expect(win.locator('.chatw-file')).toHaveCount(1);
  await expect(input).toHaveValue('Счёт во вложении');
  await expect(page.getByRole('alert')).toContainText('Сервис не ответил');
  // повтор: уходит только сообщение с тем же файлом
  await expect(win.getByRole('button', { name: 'Отправить' })).toBeEnabled();
  await input.press('Enter');
  await expect(win.locator('.comms-bubble.is-out .comms-text')).toHaveText('Счёт во вложении');
  await expect(win.locator('.chatw-file')).toHaveCount(0);
  expect(uploads).toHaveLength(1);
  const sent = (await api.deal(deal.id)).communications.find(row => row.direction === 'outgoing');
  expect(sent.attachments).toHaveLength(1);
});

test('значок новых на карточке воронки — и без поля «Задача» в виде карточки', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Воронка чата') });
  const [stage] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  await api.put(`/api/pipelines/${pipeline.id}/card-layout`, { fields: ['client', 'price'], show_avatar: false });
  const phone = uniquePhone();
  const name = uniqueName('Марина');
  const contact = await api.post('/api/contacts', { name, phone: phone.input });
  const dealName = uniqueName('Чат без задач');
  const deal = await api.createDeal(dealName, stage.id, { contact_id: contact.id });
  await service.message({ peer: phone.input, text: 'Добрый вечер', sent_at: ago(0.1), deal_id: deal.id });
  await page.setViewportSize(WIDE);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const badge = card(page, dealName).getByRole('button', { name: /^Новых сообщений: 1, ждёт ответа/ });
  await expect(badge).toBeVisible();
  await expect(card(page, dealName).locator('.card-task-status')).toHaveCount(0);
  if (SHOTS) await card(page, dealName).screenshot({ path: `${SHOTS}/chat-card-badge-no-task.png` });
  await badge.click();
  await expect(chatWindow(page, { name: dealName }).locator('.comms-text')).toHaveText(['Добрый вечер']);
});
