// Форма задачи в ленте сделки: всё в одну строку, скрепка и «Поставить» внутри поля, крестик «Отменить», постановка с файлом.
import { test, expect, uniqueName } from './fixtures.js';

// 1×1 PNG: вложение для проверки скрепки
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const middle = box => box.y + box.height / 2;

async function openTaskForm(page, api) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Задача в сделке'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  // форма по умолчанию свёрнута; «Поставить задачу» в шапке раскрывает её сразу на задаче
  await page.getByRole('button', { name: 'Поставить задачу', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Задача' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('form.deal-compose')).not.toHaveClass(/is-moving/); // форма доехала
  return deal;
}
const dealTasks = async (api, dealId) =>
  (await api.get('/api/tasks?state=all')).filter(task => task.deal_id === dealId);

test('при ширине окна 1280 срок, исполнитель, тип и оформление стоят в одну строку, скрепка и «Поставить» — внизу справа в рамке поля', async ({
  page,
  api,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openTaskForm(page, api);
  const toolbar = page.getByRole('toolbar', { name: 'Оформление текста' });
  const controls = ['Срок задачи', 'Кому задача', 'Тип задачи', 'Ж', 'Чек-лист', 'Важная задача'];
  const boxes = await Promise.all(
    controls.map(name => toolbar.getByRole('button', { name, exact: true }).boundingBox()),
  );
  const row = middle(boxes[0]);
  for (const [index, box] of boxes.entries())
    expect(Math.abs(middle(box) - row), `${controls[index]} в той же строке`).toBeLessThan(6);

  // рамку поля рисует обёртка: под текстом — нижняя строка со скрепкой и «Поставить» (сетка — deal-composer-layout.spec.js)
  const frame = await page.locator('form.deal-compose .rich-editable-wrap').boundingBox();
  const text = await page.getByRole('textbox', { name: 'Что нужно сделать' }).boundingBox();
  const clip = await page.getByRole('button', { name: /^Прикрепить файл или скриншот/ }).boundingBox();
  const submit = await page
    .locator('form.deal-compose')
    .getByRole('button', { name: 'Поставить', exact: true })
    .boundingBox();
  for (const box of [clip, submit]) {
    expect(box.y).toBeGreaterThanOrEqual(text.y + text.height);
    expect(frame.y + frame.height - (box.y + box.height)).toBeLessThan(16);
  }
  expect(clip.x + clip.width).toBeLessThanOrEqual(submit.x);
  expect(frame.x + frame.width - (submit.x + submit.width)).toBeLessThan(16);
});

test('крестик «Отменить» очищает форму и возвращает к примечанию, задача не ставится', async ({ page, api }) => {
  const deal = await openTaskForm(page, api);
  await page.getByRole('textbox', { name: 'Что нужно сделать' }).fill('Передумали');
  await page.getByRole('button', { name: 'Отменить задачу' }).click();
  await expect(page.getByRole('tab', { name: 'Примечание' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Задача' }).click();
  await expect(page.getByRole('textbox', { name: 'Что нужно сделать' })).toHaveText('');
  expect(await dealTasks(api, deal.id)).toHaveLength(0);
});

test('задача с типом и файлом ставится по Cmd/Ctrl+Enter и появляется в ленте', async ({ page, api }) => {
  const deal = await openTaskForm(page, api);
  const text = uniqueName('Позвонить и уточнить бюджет');
  await page.getByRole('button', { name: 'Тип задачи' }).click();
  // «Встреча», «Пинг», «КП» — свои вкладки, в списке типа у «Задачи» их нет
  await page.getByRole('option', { name: 'Письмо', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /^Прикрепить файл или скриншот/ }).click();
  await (await chooser).setFiles({ name: 'скриншот.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByRole('button', { name: 'Убрать скриншот.png' })).toBeVisible();
  const field = page.getByRole('textbox', { name: 'Что нужно сделать' });
  await field.fill(text);
  await field.press('ControlOrMeta+Enter');

  // открытая задача — строкой в блоке над формой: тип и текст
  const row = page.locator('.deal-open-tasks .open-task', { hasText: text });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Письмо');
  await expect(field).toHaveText('');
  await expect(page.getByRole('button', { name: 'Убрать скриншот.png' })).toHaveCount(0);
  const [task] = await dealTasks(api, deal.id);
  expect(task).toMatchObject({ title: text, task_type: 'Письмо' });
  // картинка задачи — миниатюра в строке задачи
  await expect(row.getByRole('img', { name: 'скриншот.png' })).toBeVisible();
});

test('теги в шапке сделки: «+», подсказка по Enter, новый тег запятой, удаление крестиком', async ({ page, api }) => {
  const [stage] = await api.stages();
  const known = uniqueName('Ритейл');
  await api.createDeal(uniqueName('С тегом'), stage.id, { tags: known });
  const deal = await api.createDeal(uniqueName('Теги'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  const hero = page.locator('.detail-id');
  await hero.getByRole('button', { name: 'Добавить тег' }).click();
  await page.getByLabel('Новый тег').fill(known.split(' ')[1]);
  await expect(page.getByRole('option', { name: known })).toBeVisible();
  await page.getByLabel('Новый тег').press('Enter');
  await page.getByLabel('Новый тег').fill('Важный клиент');
  await page.getByLabel('Новый тег').press(',');
  await expect.poll(async () => (await api.deal(deal.id)).tags).toBe(`${known}, Важный клиент`);
  await page.getByLabel('Новый тег').press('Escape');
  await hero.getByRole('button', { name: `Убрать тег ${known}` }).click();
  await expect.poll(async () => (await api.deal(deal.id)).tags).toBe('Важный клиент');
});

// набрали примечание и передумали — «Задача» забирает начатый текст
test('текст примечания переезжает в задачу при смене вкладки', async ({ page, api }) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Текст в задачу'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-compose-line-text').click();
  await page.getByRole('textbox', { name: 'Написать примечание' }).fill('позвонить в четверг');
  await page.getByRole('tab', { name: 'Задача' }).click();
  await expect(page.getByRole('textbox', { name: 'Что нужно сделать' })).toHaveText('позвонить в четверг');
  await page.getByRole('tab', { name: 'Примечание' }).click();
  await expect(page.getByRole('textbox', { name: 'Написать примечание' })).toHaveText('позвонить в четверг');
});
