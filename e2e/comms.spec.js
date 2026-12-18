// Звонки и переписка: администратор заводит подключение в «Настройки →
// Интеграции». Название, вид, каналы, адрес мостика, воронка, галочка «Перезвонить»; ключ и секрет видны один раз,
// /api/me сообщает браузеру, какие кнопки показывать.
import { createServer } from 'node:http';
import { commsTest as test, expect, uniqueName, uniquePhone, openSettingsSection } from './fixtures.js';
import { bridge, cleanBridges, dealWithContact, linksOff } from './comms-bridge.js';
import { card, WIDE } from './board.js';

const section = page => page.locator('section', { has: page.getByRole('heading', { name: 'Звонки и переписка' }) });

test('подключение в настройках: название, вид, каналы, адрес, воронка, галочка «Перезвонить»', async ({
  page,
  api,
}) => {
  const [pipeline] = await api.pipelines();
  const phoneName = uniqueName('Телефония');
  const chatName = uniqueName('Мессенджеры');
  await page.goto('/settings');
  await openSettingsSection(page, 'Интеграции');
  const card = section(page);
  await expect(card).toBeVisible();

  // телефония: каналов нет, галочка «Перезвонить» включена сразу
  await card.getByRole('button', { name: 'Подключить сервис' }).click();
  await card.getByLabel('Название').fill(phoneName);
  await expect(card.getByRole('button', { name: 'Вид' })).toContainText('Телефония');
  await expect(card.getByRole('group', { name: 'Каналы' })).toHaveCount(0);
  await card.getByLabel('Адрес мостика').fill('https://bridge.example.com/calls');
  await card.getByRole('button', { name: 'Воронка' }).click();
  await page
    .getByRole('listbox', { name: 'Воронка' })
    .getByRole('option', { name: pipeline.name, exact: true })
    .click();
  const callback = card.getByLabel('Задача «Перезвонить» на пропущенный звонок');
  await expect(callback).toBeChecked();
  await card.getByRole('button', { name: 'Подключить', exact: true }).click();

  // ключ и секрет — один раз
  const revealed = page.locator('.integrations-revealed');
  await expect(revealed.getByText('Ключ API для мостика')).toBeVisible();
  await expect(revealed.getByText('Секрет подписи webhook')).toBeVisible();
  await expect(revealed.locator('code').first()).toHaveText(/^tcrm_/);
  const row = card.locator('.integrations-row', { hasText: phoneName });
  await expect(row).toContainText('Работает');
  await expect(row).toContainText('телефония');
  await expect(row).toContainText(`«${pipeline.name}»`);
  await expect(row).toContainText('пропущенный звонок ставит задачу «Перезвонить»');
  expect((await api.get('/api/me')).comms.call).toBe(true);
  await expect(row.getByRole('button', { name: 'Настроить' })).toHaveClass(/\bbtn\b/);
  // ключ и вебхук подключения в общих списках — с его именем и без кнопок правки
  const keyRow = page.locator('.integrations-row', { hasText: `подключение «${phoneName}»` });
  await expect(keyRow).toHaveCount(2);
  for (const name of ['Отозвать', 'Сменить секрет', 'Удалить webhook'])
    await expect(keyRow.getByRole('button', { name })).toHaveCount(0);
  await expect(keyRow.getByRole('checkbox')).toHaveCount(0);

  // переписка: каналы из готовых и свой
  await card.getByRole('button', { name: 'Подключить сервис' }).click();
  await card.getByLabel('Название').fill(chatName);
  await card.getByRole('button', { name: 'Вид' }).click();
  await page.getByRole('listbox', { name: 'Вид' }).getByRole('option', { name: 'Переписка' }).click();
  await expect(card.getByLabel('Задача «Перезвонить» на пропущенный звонок')).toHaveCount(0);
  await card.getByLabel('WhatsApp').check();
  await card.getByLabel('Telegram').check();
  await card.getByLabel('Код канала').fill('max');
  await card.getByLabel('Подпись канала').fill('MAX');
  await card.getByRole('button', { name: 'Добавить канал' }).click();
  await expect(card.getByLabel('MAX')).toBeChecked();
  // снятый свой канал остаётся в списке до закрытия формы
  await card.getByLabel('MAX').uncheck();
  await expect(card.getByLabel('MAX')).not.toBeChecked();
  await card.getByLabel('MAX').check();
  await card.getByLabel('Адрес мостика').fill('https://bridge.example.com/chats');
  // COMMS_SHOTS=<папка> — снимки раздела для владельца продукта
  const shots = process.env.COMMS_SHOTS;
  if (shots) await card.screenshot({ path: `${shots}/comms-form.png` });
  await card.getByRole('button', { name: 'Подключить', exact: true }).click();
  const chatRow = card.locator('.integrations-row', { hasText: chatName });
  await expect(chatRow).toContainText('каналы: WhatsApp, Telegram, MAX');
  if (shots) await page.locator('.integrations-page').screenshot({ path: `${shots}/comms-created.png` });
  const me = await api.get('/api/me');
  for (const code of ['whatsapp', 'telegram', 'max'])
    expect(me.comms.channels.map(channel => channel.code)).toContain(code);

  // «Настроить»: выключение снимает кнопку «Позвонить», если других подключений телефонии нет
  await row.getByRole('button', { name: 'Настроить' }).click();
  await expect(card.getByLabel('Название')).toHaveValue(phoneName);
  await expect(card.getByLabel('Адрес мостика')).toHaveValue('https://bridge.example.com/calls');
  await card.getByLabel('Задача «Перезвонить» на пропущенный звонок').uncheck();
  await card.getByLabel('Включено').uncheck();
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(row).toContainText('Выключено');
  await expect(row).not.toContainText('Перезвонить');
  const links = await api.get('/api/integrations/links');
  const saved = links.find(link => link.name === phoneName);
  expect(saved).toMatchObject({ active: 0, missed_task: 0, pipeline_id: pipeline.id });
  // других подключений телефонии на сервере теста нет: кнопки «Позвонить» больше нет
  expect((await api.get('/api/me')).comms.call).toBe(false);

  // после перезагрузки ключа и секрета на экране нет
  await page.goto('/settings');
  await openSettingsSection(page, 'Интеграции');
  await expect(section(page).locator('.integrations-row', { hasText: phoneName })).toBeVisible();
  await expect(page.locator('.integrations-revealed')).toHaveCount(0);
});

test('подключение с воронкой в архиве: при правке видна воронка «в архиве» и просьба выбрать другую', async ({
  page,
  api,
}) => {
  const [live] = await api.pipelines();
  const old = await api.post('/api/pipelines', { name: uniqueName('Воронка подключения') });
  const name = uniqueName('Чаты');
  await api.post('/api/integrations/links', {
    name,
    kind: 'messaging',
    channels: [{ code: 'whatsapp', title: 'WhatsApp' }],
    url: 'https://bridge.example.com/archived',
    pipeline_id: old.id,
  });
  await api.patch(`/api/pipelines/${old.id}`, { archived: true });
  await page.goto('/settings');
  await openSettingsSection(page, 'Интеграции');
  const card = section(page);
  const row = card.locator('.integrations-row', { hasText: name });
  await expect(row).toContainText(`«${old.name}» (в архиве)`);
  await row.getByRole('button', { name: 'Настроить' }).click();
  await expect(card.getByRole('button', { name: 'Воронка' })).toContainText(`${old.name} (в архиве)`);
  await expect(card.getByText('Воронка в архиве: выберите другую.')).toBeVisible();
  const save = card.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(save).toBeDisabled();
  await card.getByRole('button', { name: 'Воронка' }).click();
  await page.getByRole('listbox', { name: 'Воронка' }).getByRole('option', { name: live.name, exact: true }).click();
  await expect(card.getByText('Воронка в архиве: выберите другую.')).toHaveCount(0);
  await save.click();
  await expect(row).toContainText(`«${live.name}»`);
  await expect(row).not.toContainText('в архиве');
});

// --- лента, кнопки, быстрое окно и «Входящие» (Мостик здесь — сам тест: подключение
// заводится через API настроек, события приходят по его ключу в /api/v1, запись звонка отдаёт свой сервер
// на 127.0.0.1 (TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS в playwright.config.js). Тесты файла идут по порядку в одном
// процессе: подключения, заведённые здесь, в конце выключаются.

// запись звонка: тишина WAV 8 кГц той же длины, что duration_sec у звонка (плеер берёт длину из файла),
// сервер отвечает на Range кусками (206), как сервис телефонии
function wav(sec) {
  const samples = 8000 * sec;
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + samples, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36);
  head.writeUInt32LE(samples, 40);
  return Buffer.concat([head, Buffer.alloc(samples, 128)]);
}
const wavs = new Map(); // длина в секундах → файл
let recordings = null;
async function recordingUrl(sec) {
  if (!wavs.has(sec)) wavs.set(sec, wav(sec));
  if (!recordings) {
    const server = createServer((req, res) => {
      const file = wavs.get(Number(/\/call-(\d+)\.wav$/.exec(req.url)?.[1]));
      if (!file) return res.writeHead(404).end();
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (!range) {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': file.length, 'Accept-Ranges': 'bytes' });
        return res.end(file);
      }
      const start = Number(range[1]),
        end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
      res.writeHead(206, {
        'Content-Type': 'audio/wav',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${file.length}`,
        'Accept-Ranges': 'bytes',
      });
      res.end(file.subarray(start, end + 1));
    });
    await new Promise(ready => server.listen(0, '127.0.0.1', ready));
    recordings = server;
  }
  return `http://127.0.0.1:${recordings.address().port}/call-${sec}.wav`;
}
test.afterAll(async () => {
  if (recordings) await new Promise(closed => recordings.close(closed));
});

test.afterEach(async ({ api }) => cleanBridges(api));

const SHOTS = process.env.COMMS_SHOTS;
const ago = hours => new Date(Date.now() - hours * 36e5).toISOString();

test('без подключений нет ни кнопок звонка через сервис, ни каналов переписки', async ({ page, api }) => {
  await linksOff(api);
  const { deal, phone } = await dealWithContact(api);
  await page.goto(`/deals/${deal.id}`);
  await expect(page.locator('.deal-contact').first()).toBeVisible();
  // у телефона контакта — только обычный звонок, без меню телефонии и без значков мессенджеров
  await expect(page.locator('.comms-channel-btn')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Через телефонию' })).toHaveCount(0);
  const me = await api.get('/api/me');
  expect(me.comms).toEqual({ call: false, channels: [], mail: [] });
  // быстрое окно: «Написать» без строк «— в CRM»
  await api.post('/api/tasks', { title: 'Перезвонить', deal_id: deal.id, due_at: ago(-3) });
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  await card(page, deal.name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${deal.name}` });
  await expect(panel.getByRole('link', { name: 'Позвонить' })).toHaveAttribute('href', `tel:${phone.tel}`);
  await panel.getByRole('button', { name: 'Написать' }).click();
  await expect(panel.getByRole('menu', { name: 'Написать' })).not.toContainText('в CRM');
});

test('звонок из API виден в ленте: направление, номер, длительность, плеер играет (запрос к записи — 206)', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api);
  await service.call({
    from: phone.input,
    status: 'answered',
    duration_sec: 157,
    recording_url: await recordingUrl(157),
    deal_id: deal.id,
  });
  await page.goto(`/deals/${deal.id}`);
  const entry = page.locator('.comms-call');
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText('Входящий звонок');
  await expect(entry).toContainText('2 мин 37 с');
  await expect(entry).toContainText(service.phoneLink.name);
  // значок канала — в колонке даты
  await expect(page.locator('.journal-row', { has: entry }).locator('.comms-rail .comms-ico-in')).toHaveCount(1);
  const player = entry.getByRole('group', { name: 'Запись звонка' });
  await expect(player).toContainText('0:00 / 2:37');
  // первый запрос плеера: Chromium и WebKit на macOS просят кусок (Range) и получают 206, WebKit на Linux (GStreamer)
  // с начала файла идёт без Range и получает 200 — в CI тест ждал 206 до таймаута. Ждём любой удачный
  // ответ, а перемотку через CRM проверяем запросом с Range ниже
  const recorded = page.waitForResponse(reply => reply.url().includes('/recording') && reply.ok());
  await player.getByRole('button', { name: 'Слушать' }).click();
  const recording = await recorded;
  await expect(player.getByRole('button', { name: 'Пауза' })).toBeVisible();
  const part = await page.request.get(recording.url(), { headers: { Range: 'bytes=100-199' } });
  expect(part.status()).toBe(206);
  expect(part.headers()['content-range']).toMatch(/^bytes 100-199\/\d+$/);
  expect((await part.body()).length).toBe(100);
  // длина из файла записи совпадает с длительностью звонка
  await expect(player).toContainText('/ 2:37');
  await player.getByRole('button', { name: 'Скорость 1×' }).click();
  await expect(player.getByRole('button', { name: 'Скорость 1,5×' })).toBeVisible();
  if (SHOTS) await page.locator('.detail-timeline').screenshot({ path: `${SHOTS}/deal-call.png` });
});

test('пропущенный звонок — красный значок и подпись', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api);
  await service.call({ from: phone.input, status: 'missed', deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  const entry = page.locator('.comms-call');
  await expect(entry).toHaveClass(/is-missed/);
  await expect(entry.locator('.comms-call-title')).toHaveText('Пропущенный звонок');
  const color = await entry.locator('.comms-call-title').evaluate(el => getComputedStyle(el).color);
  const danger = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--danger)';
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  expect(color).toBe(danger);
  await expect(page.locator('.journal-row', { has: entry }).locator('.comms-rail .comms-ico-missed')).toHaveCount(1);
  await expect(entry.getByRole('group', { name: 'Запись звонка' })).toHaveCount(0);
});

// 1×1 PNG: «скриншот» из буфера
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

test('«Итог звонка» сохраняется, Cmd+V скриншота — вложение итога', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api);
  const saved = await service.call({ from: phone.input, status: 'answered', duration_sec: 61, deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  const entry = page.locator('.comms-call');
  // поле итога открывается кнопкой в строке звонка
  await entry.getByRole('button', { name: 'Добавить итог' }).click();
  const field = entry.getByRole('textbox', { name: 'Итог звонка' });
  await field.fill('Договорились прислать КП до пятницы');
  await field.evaluate((el, data) => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(entry.locator('.comms-summary-files')).toContainText('скриншот-');
  await entry.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(entry.locator('.comms-summary-text')).toContainText('Итог звонка: Договорились прислать КП до пятницы');
  await expect(entry.locator('.attachment-thumb')).toHaveCount(1);
  const row = (await api.deal(deal.id)).communications.find(item => item.id === saved.id);
  expect(row.body).toBe('Договорились прислать КП до пятницы');
  expect(row.attachments.map(file => file.mime_type)).toEqual(['image/png']);
  const history = await api.get(`/api/deals/${deal.id}/activity`);
  expect(history.map(item => item.event)).toContain('Итог звонка записан');
  // правка итога
  await entry.getByRole('button', { name: 'Изменить итог' }).click();
  await entry.getByRole('textbox', { name: 'Итог звонка' }).fill('КП до понедельника');
  await entry.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(entry.locator('.comms-summary-text')).toContainText('Итог звонка: КП до понедельника');
});

test('сообщения подряд — одно окно с шапкой и датами, «Открыть чат» зовёт окно чата', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api);
  await service.message({ peer: phone.input, text: 'Пришлите, пожалуйста, КП', sent_at: ago(26), deal_id: deal.id });
  await service.message({ peer: phone.input, text: 'Спасибо, получили', sent_at: ago(2), deal_id: deal.id });
  await service.message({ peer: phone.input, text: 'Директор посмотрит вечером', sent_at: ago(1.9), deal_id: deal.id });
  const out = await api.post(`/api/deals/${deal.id}/messages`, {
    channel: 'whatsapp',
    contact_id: contact.id,
    text: 'Договор с датой 15.12 отправила на почту',
  });
  await service.status(out.id, { status: 'read' });
  await page.goto(`/deals/${deal.id}`);
  const windows = page.locator('.comms-window');
  await expect(windows).toHaveCount(1);
  const win = windows.first();
  await expect(win.locator('.comms-window-head')).toContainText('WhatsApp');
  await expect(win.locator('.comms-window-head')).toContainText(contact.name);
  await expect(win.locator('.comms-bubble')).toHaveCount(4);
  await expect(win.locator('.comms-bubble.is-in')).toHaveCount(3);
  await expect(win.locator('.comms-bubble.is-out')).toHaveCount(1);
  // разделители по дням: у каждого дня переписки свой (около полуночи сообщения ложатся в три дня, а не в два)
  const days = new Set([ago(26), ago(2), ago(1.9), ago(0)].map(at => new Date(at).toDateString()));
  await expect(win.locator('.comms-day')).toHaveCount(days.size);
  await expect(win.locator('.comms-bubble.is-out .comms-tick')).toHaveClass(/is-read/);
  await expect(win.locator('.comms-bubble.is-out .comms-tick')).toHaveAttribute('title', 'Прочитано');
  // окно — одна запись ленты, значок WhatsApp в колонке даты
  await expect(page.locator('.journal-row', { has: win }).locator('.comms-rail .comms-brand-whatsapp')).toHaveCount(1);
  const opened = page.evaluate(
    () =>
      new Promise(resolve =>
        window.addEventListener('today-crm:open-chat', event => resolve(event.detail), { once: true }),
      ),
  );
  await win.getByRole('button', { name: 'Открыть чат' }).click();
  expect(await opened).toMatchObject({ deal_id: deal.id, channel: 'whatsapp', contact_id: contact.id });
  if (SHOTS) {
    await page.locator('.detail-timeline').screenshot({ path: `${SHOTS}/deal-chat.png` });
    // тёмная тема — та же лента: значки и пузыри на токенах графита
    await page.evaluate(() => (document.documentElement.dataset.theme = 'graphite'));
    await page.locator('.detail-timeline').screenshot({ path: `${SHOTS}/deal-chat-dark.png` });
  }
});

test('длинная переписка: окно открыто на последнем сообщении, у верха дочитывает следующую страницу', async ({
  page,
  api,
  request,
}) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api);
  // 35 сообщений: карточка отдаёт последние 30, ещё 5 — следующей страницей ленты
  for (let n = 1; n <= 35; n++) await service.message({ peer: phone.input, text: `Сообщение ${n}`, deal_id: deal.id });
  await page.goto(`/deals/${deal.id}`);
  const win = page.locator('.comms-window');
  await expect(win).toHaveCount(1);
  const bubbles = win.locator('.comms-bubble');
  await expect(bubbles).toHaveCount(30);
  const body = win.locator('.comms-window-body');
  // открыто внизу: последнее сообщение видно, первое загруженное — нет
  await expect(bubbles.last().locator('.comms-text')).toHaveText('Сообщение 35');
  await expect.poll(() => body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
  const head = win.locator('.comms-window-head');
  await head.getByRole('button', { name: /^↑ ещё 25 раньше/ }).click();
  // у верха окна — следующая страница: 35 сообщений, первое — самое раннее, читаемое место не прыгнуло наверх
  await expect(bubbles).toHaveCount(35);
  await expect(bubbles.first().locator('.comms-text')).toHaveText('Сообщение 1');
  await expect(head.getByRole('button', { name: /^↑ ещё 30 раньше/ })).toBeVisible();
  expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

// «Повторить» под пределом частоты: 30 звонков и сообщений в минуту на сотрудника, а сотрудник у всех тестов сервера
// один. Тесты переписки перед этим выбирали минуту, /retry отвечал 429, пузырь оставался красным, и тест проходил
// только повтором через минуту. На 429 ждём, сколько сказал сервер, и жмём снова, как человек
async function retryUnderLimit(page, button) {
  for (;;) {
    const reply = page.waitForResponse(r => r.url().endsWith('/retry') && r.request().method() === 'POST');
    await button.click();
    const answer = await reply;
    if (answer.status() !== 429) return answer;
    await page.waitForTimeout(Number(answer.headers()['retry-after'] || 1) * 1000);
  }
}

test('ошибка доставки — красный пузырь и «Повторить»: сообщение снова отправляется', async ({ page, api, request }) => {
  test.setTimeout(100_000);
  const service = await bridge(api, request);
  const { deal, contact } = await dealWithContact(api);
  const out = await api.post(`/api/deals/${deal.id}/messages`, {
    channel: 'whatsapp',
    contact_id: contact.id,
    text: 'И ещё счёт на предоплату',
  });
  await service.status(out.id, { status: 'failed', error: 'сервис не ответил' });
  await page.goto(`/deals/${deal.id}`);
  const bubble = page.locator('.comms-bubble.is-failed');
  await expect(bubble).toContainText('И ещё счёт на предоплату');
  const line = page.locator('.comms-fail');
  await expect(line).toContainText('не отправлено: сервис не ответил');
  expect((await retryUnderLimit(page, line.getByRole('button', { name: 'Повторить' }))).ok()).toBe(true);
  await expect(page.locator('.comms-bubble.is-failed')).toHaveCount(0);
  await expect(page.locator('.comms-bubble.is-out .comms-tick')).toHaveAttribute('title', 'Отправляется');
  const row = (await api.deal(deal.id)).communications.find(item => item.id === out.id);
  expect(row.status).toBe('pending');
  // мостик доставил повтор
  await service.status(out.id, { status: 'delivered' });
  await page.reload();
  await expect(page.locator('.comms-bubble.is-out .comms-tick')).toHaveAttribute('title', 'Доставлено');
});

test('привязка переписки к контакту руками: следующее сообщение ложится к нему', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, contact } = await dealWithContact(api);
  const nick = '@' + uniqueName('oleg').replace(/\s/g, '_');
  await service.message({
    channel: 'telegram',
    peer: nick,
    text: 'КП посмотрел, второй вариант подходит',
    deal_id: deal.id,
  });
  await page.goto(`/deals/${deal.id}`);
  const win = page.locator('.comms-window');
  await expect(win.locator('.comms-window-head')).toContainText(nick);
  await win.getByRole('button', { name: 'Привязать к контакту' }).click();
  await page.getByRole('menu', { name: 'Привязать к контакту' }).getByRole('menuitem', { name: contact.name }).click();
  await expect(win.locator('.comms-window-head')).toContainText(contact.name);
  await expect(win.getByRole('button', { name: 'Привязать к контакту' })).toHaveCount(0);
  // следующее сообщение без номера сделки — сразу в эту сделку
  const next = await service.message({ channel: 'telegram', peer: nick, text: 'Ещё вопрос по договору' });
  expect(next.deal_id).toBe(deal.id);
});

test('быстрое окно — одна строка последнего звонка или сообщения', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const { deal, phone } = await dealWithContact(api);
  await service.message({ peer: phone.input, text: 'Добрый день', sent_at: ago(3), deal_id: deal.id });
  await service.call({
    from: phone.input,
    direction: 'outgoing',
    to: phone.input,
    status: 'answered',
    duration_sec: 157,
    recording_url: await recordingUrl(157),
    deal_id: deal.id,
  });
  await api.post('/api/tasks', { title: 'Отправить КП', deal_id: deal.id, due_at: ago(-3) });
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  await card(page, deal.name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${deal.name}` });
  const last = panel.locator('.dqp-last');
  await expect(last).toHaveCount(1);
  await expect(last).toContainText('Последнее:');
  await expect(last).toContainText('исходящий звонок');
  await expect(last).toContainText('2:37');
  await expect(last.getByRole('group', { name: 'Запись звонка' })).toBeVisible();
  // «Написать»: каналы CRM первыми, потом мессенджеры на компьютере
  await panel.getByRole('button', { name: 'Написать' }).click();
  const menu = panel.getByRole('menu', { name: 'Написать' });
  await expect(menu.getByRole('menuitem').first()).toHaveText('WhatsApp — в CRM');
  await expect(menu).toContainText('Telegram — в CRM');
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/quick.png` });
});

test('заявка из звонка: значок источника, звонки с плеером и переписка в заявке', async ({ page, api, request }) => {
  const service = await bridge(api, request);
  const phone = uniquePhone();
  const first = await service.call({ from: phone.input, status: 'missed' });
  expect(first.inbox_lead_id).toBeTruthy();
  await service.call({
    from: phone.input,
    status: 'answered',
    duration_sec: 108,
    recording_url: await recordingUrl(108),
  });
  await service.message({ peer: phone.input, text: 'Нужен сайт для кофейни, пришлите примеры' });
  // «Входящие» — список заявок воронки, заявка открывается из списка
  await page.goto('/inbox');
  await page
    .locator('.inbox-list-item', { hasText: phone.tel.replace('+', '') })
    .first()
    .click();
  const item = page.locator('.inbox-list-item.active');
  // источник — первый звонок: пропущенный, красный значок
  await expect(item.locator('.inbox-list-source .comms-ico-missed')).toHaveCount(1);
  const section = page.locator('.inbox-comms');
  await expect(section).toContainText('Звонки и переписка');
  // время заявки в списке и время её первого звонка — одно (оба из UTC сервера в часовом поясе браузера)
  const callTime = /\d{1,2}:\d{2}/.exec(await section.locator('.inbox-comms-time').first().innerText())[0];
  await expect(item.locator('.inbox-list-date')).toContainText(callTime);
  await expect(section.locator('.comms-call')).toHaveCount(2);
  await expect(section.locator('.comms-call.is-missed')).toHaveCount(1);
  await expect(section.getByRole('group', { name: 'Запись звонка' })).toHaveCount(1);
  await expect(section.locator('.comms-window .comms-bubble')).toHaveCount(1);
  await expect(section.getByRole('textbox', { name: 'Сообщение' })).toBeVisible();
  // Ответ прямо в заявке, «Итог звонка» остаётся в сделке.
  await expect(section.getByRole('textbox', { name: 'Итог звонка' })).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Открыть чат' })).toHaveCount(0);
  if (SHOTS) await page.locator('.inbox-layout').screenshot({ path: `${SHOTS}/inbox.png` });
});

test.describe('телефон', () => {
  test.use({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });

  test('«Позвонить» — tel:, при телефонии в меню «Через телефонию»; «Написать» — каналы CRM', async ({
    page,
    api,
    request,
  }) => {
    const service = await bridge(api, request);
    const { deal, phone } = await dealWithContact(api);
    await service.call({
      from: phone.input,
      status: 'answered',
      duration_sec: 252,
      recording_url: await recordingUrl(252),
      deal_id: deal.id,
    });
    await service.message({ peer: phone.input, text: 'Пришлите, пожалуйста, КП на почту', deal_id: deal.id });
    await page.goto(`/deals/${deal.id}`);
    const main = page.locator('.phone-action.is-main');
    await expect(main).toHaveAttribute('href', `tel:${phone.tel}`);
    await main.click();
    const sheet = page.getByRole('dialog', { name: 'Позвонить' });
    await expect(sheet.getByRole('link', { name: /С этого телефона/ })).toHaveAttribute('href', `tel:${phone.tel}`);
    const asked = page.waitForResponse(reply => reply.url().endsWith(`/api/deals/${deal.id}/call`));
    await sheet.getByRole('button', { name: /Через телефонию/ }).click();
    expect((await asked).status()).toBe(202);
    await expect(page.getByRole('status').filter({ hasText: 'Сервис звонит вам' })).toBeVisible();
    await page.getByRole('button', { name: 'Написать', exact: true }).click();
    const write = page.getByRole('dialog', { name: 'Написать' });
    await expect(write).toContainText('WhatsApp — в CRM');
    await expect(write).toContainText('Telegram — в CRM');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-write.png` });
    // лента на телефоне: колонки даты нет, значок звонка — в начале строки
    await write.getByRole('button', { name: 'Закрыть' }).click();
    await page.getByRole('button', { name: 'История', exact: true }).click();
    const call = page.locator('.comms-call');
    await expect(call.locator('.comms-inline .comms-ico-in')).toBeVisible();
    await expect(page.locator('.comms-rail').first()).toBeHidden();
    await expect(page.locator('.comms-window .comms-bubble')).toHaveCount(1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-feed.png` });
  });
});
