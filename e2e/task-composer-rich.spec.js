// Окно «Новая задача» на поле карточки сделки: [Ж] и «Чек-лист» в строке срока
// справа, без «• список»; жирное видно в ленте, «Задачах» и быстром окне; старая задача со строками «• пункт» при правке
// без касания текста сохраняется байт в байт, правка одной буквы меняет только её (пустые строки не удваиваются).
import { test, expect, uniqueName } from './fixtures.js';
import { card, WIDE } from './board.js';

// к имени пункта прибавляются числа со значков: «Настройки 2», «Задачи 2 3» (просроченные и на сегодня)
const nav = (page, name) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}( \\d+)*$`) });

async function openNew(page, dealName) {
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  await nav(page, 'Задачи').hover();
  await page
    .locator('.hover-menu')
    .filter({ has: page.getByRole('heading', { name: 'ЗАДАЧИ' }) })
    .getByRole('button', { name: /Новая задача/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Новая задача' });
  await dialog.getByRole('textbox', { name: 'Контакт, сделка или компания' }).fill(dealName);
  await dialog.locator('.task-composer-results button', { hasText: dealName }).first().click();
  return dialog;
}

test('«Новая задача»: [Ж] и «Чек-лист» справа в строке срока, без «• список»; задача уходит с жирным и пунктами', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const dealName = uniqueName('Окно задачи');
  const deal = await api.createDeal(dealName, stage.id);
  const dialog = await openNew(page, dealName);
  const toolbar = dialog.getByRole('toolbar', { name: 'Оформление текста' });
  await expect(toolbar.getByRole('button', { name: 'Ж', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: '• список' })).toHaveCount(0);
  // срок, исполнитель и тип — в той же строке, что [Ж] и «Чек-лист»; кнопки прижаты к правому краю поля
  const due = toolbar.getByRole('button', { name: 'Срок задачи' });
  const bold = toolbar.getByRole('button', { name: 'Ж', exact: true });
  const ck = toolbar.getByRole('button', { name: 'Чек-лист', exact: true });
  await expect(toolbar.getByRole('button', { name: 'Тип задачи' })).toBeVisible();
  const [dueBox, boldBox, ckBox, frameBox] = await Promise.all([
    due.boundingBox(),
    bold.boundingBox(),
    ck.boundingBox(),
    dialog.locator('.rich-editable-wrap').boundingBox(),
  ]);
  expect(Math.abs(dueBox.y + dueBox.height / 2 - (boldBox.y + boldBox.height / 2))).toBeLessThanOrEqual(2);
  expect(Math.abs(ckBox.x + ckBox.width - (frameBox.x + frameBox.width))).toBeLessThanOrEqual(1);

  const box = dialog.getByRole('textbox', { name: 'Что нужно сделать' });
  const word = uniqueName('Жирно');
  await box.click();
  // набор с паузой 30 мс между буквами: на скорости Playwright (1 мс) WebKit иногда ставит курсор перед первой жирной
  // буквой, и слово разрывается («Ж» + «ирно…», 3–4 из 180 прогонов; с паузой 0 из 180). Человек так
  // быстро не печатает, текст в базе в обоих случаях верный
  await page.keyboard.press('Meta+b');
  await page.keyboard.type(word, { delay: 30 });
  await page.keyboard.press('Meta+b');
  await page.keyboard.type(' и обычный', { delay: 30 });
  await expect(box.locator('b, strong')).toHaveText(word);

  await toolbar.getByRole('button', { name: 'Чек-лист', exact: true }).click();
  const frame = dialog.locator('.rich-editable-wrap');
  const input = frame.getByRole('textbox', { name: 'Новый пункт' });
  await expect(input).toBeFocused();
  await input.fill('Цены');
  await input.press('Enter');
  await input.fill('Фото');
  await input.press('Enter');
  await expect(frame.locator('.ck-row:not(.ck-new)')).toHaveCount(2);

  await dialog.getByRole('button', { name: 'Поставить', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const tasks = (await api.get('/api/tasks?state=all')).filter(t => t.deal_id === deal.id);
  expect(tasks).toHaveLength(1);
  expect(tasks[0].title).toBe(`**${word}** и обычный`);
  const { items } = await api.get(`/api/tasks/${tasks[0].id}/checklist`);
  expect(items.map(i => i.text)).toEqual(['Цены', 'Фото']);

  // жирное видно в ленте сделки, в строке «Задач», на линии задач и в быстром окне; звёздочек нигде нет
  await page.goto(`/deals/${deal.id}`);
  await expect(page.locator('.open-task-text').locator('b, strong', { hasText: word })).toBeVisible();

  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Список задач' }).click();
  await page.getByLabel('Поиск и фильтр').fill(word);
  const line = page.locator(`.tc-task-data[data-task-id="${tasks[0].id}"]`);
  await expect(line.locator('.tc-task-title-text b')).toHaveText(word);
  await expect(line.locator('.tc-task-title-text')).toHaveText(`${word} и обычный`);
  await expect(line.locator('.tc-task-title')).toHaveAttribute('title', `${word} и обычный`);
  await page.getByRole('button', { name: 'Линия задач' }).click();
  const boardCard = page.locator(`.task-board-card[data-task-id="${tasks[0].id}"]`);
  await expect(boardCard.locator('.task-description b', { hasText: word })).toBeVisible();
  await expect(boardCard).not.toContainText('**');
  await page.getByRole('button', { name: 'Список задач' }).click();

  await page.goto('/deals');
  await card(page, dealName)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${dealName}` });
  await panel.getByRole('button', { name: /^Все/ }).click();
  const text = panel.locator('.dqp-text');
  await expect(text.locator('b', { hasText: word })).toBeVisible();
  await expect(text).not.toContainText('**');
});

test('«Изменить задачу»: текст со строками «• пункт» без правки уходит на сервер байт в байт', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Старая задача'), stage.id);
  const title = '**Важно** позвонить\n• первый пункт\n• второй _пункт_\n\nконец';
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
  });
  await page.setViewportSize(WIDE);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.open-task-text', { hasText: 'позвонить' }).click();
  await page.locator('.task-inline').getByRole('button', { name: 'Изменить задачу' }).click();
  const editor = page.getByRole('dialog', { name: 'Изменить задачу' });
  await expect(editor.getByRole('textbox', { name: 'Что нужно сделать' })).toContainText('первый пункт');
  await editor.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = (await api.get('/api/tasks?state=all')).find(t => t.id === task.id);
  expect(saved.title).toBe(title);
});

test('«Изменить задачу»: текст с пустой строкой, правка одной буквы — на сервере меняется только она', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Пустая строка'), stage.id);
  const title = '**Позвонить** клиенту\n\nуточнить сроки\n\n\nконец';
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
  });
  await page.setViewportSize(WIDE);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.open-task-text', { hasText: 'клиенту' }).click();
  await page.locator('.task-inline').getByRole('button', { name: 'Изменить задачу' }).click();
  const editor = page.getByRole('dialog', { name: 'Изменить задачу' });
  const box = editor.getByRole('textbox', { name: 'Что нужно сделать' });
  await expect(box).toContainText('конец');
  // курсор в конец последнего слова и одна буква
  await box.click();
  await box.evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let last = null;
    while (walker.nextNode()) last = walker.currentNode;
    const range = document.createRange();
    range.setStart(last, last.length);
    range.collapse(true);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.type('!');
  await editor.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = (await api.get('/api/tasks?state=all')).find(t => t.id === task.id);
  expect(saved.title).toBe(title + '!');
});

test('«Изменить задачу»: пункты чек-листа пишутся сразу, без «Сохранить»', async ({ page, api }) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Пункты в окне'), stage.id);
  const task = await api.post('/api/tasks', {
    title: 'Собрать КП',
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
  });
  await page.setViewportSize(WIDE);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.open-task-text', { hasText: 'Собрать КП' }).click();
  await page.locator('.task-inline').getByRole('button', { name: 'Изменить задачу' }).click();
  const editor = page.getByRole('dialog', { name: 'Изменить задачу' });
  await editor.getByRole('button', { name: 'пункт', exact: true }).click();
  const input = editor.getByRole('textbox', { name: 'Новый пункт' });
  await input.fill('Цены');
  await input.press('Enter');
  await expect(editor.getByRole('checkbox', { name: 'Цены' })).toBeVisible();
  const { items } = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(items.map(i => i.text)).toEqual(['Цены']);
});
