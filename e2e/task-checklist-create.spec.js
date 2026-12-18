// Постановка задачи с чек-листом в карточке сделки: кнопка «Чек-лист», пункты через Enter,
// строки «• …» уходят в пункты, повторное нажатие убирает блок, «• список» остаётся только в примечании, сетка поля.
import { test, expect, uniqueName } from './fixtures.js';

async function openForm(page, api) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Чек-лист при постановке'), stage.id);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`/deals/${deal.id}`);
  await page.getByRole('button', { name: 'Поставить задачу', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Задача' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('form.deal-compose')).not.toHaveClass(/is-moving/);
  return deal;
}
const taskBox = page => page.getByRole('textbox', { name: 'Что нужно сделать' });
const ckButton = page =>
  page.getByRole('toolbar', { name: 'Оформление текста' }).getByRole('button', { name: 'Чек-лист', exact: true });
const newItem = page => page.getByRole('textbox', { name: 'Новый пункт' });
const dealTasks = async (api, dealId) => (await api.get('/api/tasks?state=all')).filter(t => t.deal_id === dealId);

test('три пункта через Enter, Cmd+Enter ставит задачу: пункты видны в окне задачи', async ({ page, api }) => {
  const deal = await openForm(page, api);
  const title = uniqueName('Собрать КП');
  await taskBox(page).fill(title);
  await ckButton(page).click();
  await expect(ckButton(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(newItem(page)).toBeFocused();
  await expect(newItem(page)).toHaveAttribute('placeholder', 'Первый пункт — Enter, следующий');
  for (const text of ['Цены', 'Фото зала', 'Условия']) {
    await newItem(page).fill(text);
    await newItem(page).press('Enter');
  }
  await expect(page.locator('.deal-compose .ck-row:not(.ck-new)')).toHaveCount(3);
  await expect(newItem(page)).toHaveAttribute('placeholder', 'Ещё пункт — Enter');
  await newItem(page).fill('Скидка');
  await newItem(page).press('Control+Enter'); // последний, ещё не добавленный пункт тоже уходит
  await expect(page.getByText(title).first()).toBeVisible();
  // текст задачи виден и в самом поле, пока запрос в пути: ждём задачу на сервере
  await expect.poll(async () => (await dealTasks(api, deal.id)).length).toBe(1);
  const [task] = await dealTasks(api, deal.id);
  const { items } = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(items.map(i => i.text)).toEqual(['Цены', 'Фото зала', 'Условия', 'Скидка']);
  // форма опустела: блок пунктов закрыт
  await expect(page.locator('.deal-compose .ck')).toHaveCount(0);

  await page.goto('/tasks');
  // список задач — страницами: своя задача находится поиском по названию
  await page.getByLabel('Поиск и фильтр').fill(title);
  await page.locator(`.tc-task-data[data-task-id="${task.id}"]`).getByRole('button', { name: title }).click();
  const dialog = page.locator(`.task-inline[data-block-task-id="${task.id}"]`);
  await expect(dialog.locator('.task-checklist-row:has(input[type=checkbox])')).toHaveCount(4);
});

test('строки «• …» уходят в пункты, повторное «Чек-лист» убирает блок и пункты', async ({ page, api }) => {
  const deal = await openForm(page, api);
  await page.getByRole('textbox', { name: 'Что нужно сделать' }).click();
  await page.keyboard.insertText('Собрать КП');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('• Цены');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('• Фото');
  await ckButton(page).click();
  const rows = page.locator('.deal-compose .ck-row:not(.ck-new) .ck-text');
  await expect(rows).toHaveText(['Цены', 'Фото']);
  await expect(taskBox(page)).toHaveText('Собрать КП');
  // повторное нажатие: блок и пункты уходят, текст остаётся
  await ckButton(page).click();
  await expect(page.locator('.deal-compose .ck')).toHaveCount(0);
  await expect(ckButton(page)).toHaveAttribute('aria-pressed', 'false');
  await ckButton(page).click();
  await expect(page.locator('.deal-compose .ck-row:not(.ck-new)')).toHaveCount(0);
  // крестик убирает один пункт
  await newItem(page).fill('Раз');
  await newItem(page).press('Enter');
  await newItem(page).fill('Два');
  await newItem(page).press('Enter');
  await page.getByRole('button', { name: 'Убрать пункт' }).first().click();
  await expect(rows).toHaveText(['Два']);
  expect(await dealTasks(api, deal.id)).toHaveLength(0);
});

test('«• список» нет во вкладке «Задача» и есть в «Примечании»', async ({ page, api }) => {
  await openForm(page, api);
  const bar = page.getByRole('toolbar', { name: 'Оформление текста' });
  await expect(bar.getByRole('button', { name: '• список', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Примечание' }).click();
  await expect(bar.getByRole('button', { name: '• список', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Чек-лист', exact: true })).toHaveCount(0);
});

test('сетка: флажки на линии текста, крестики по правому краю «Поставить», строки по высоте кнопок, панель в одну строку', async ({
  page,
  api,
}) => {
  await openForm(page, api);
  await taskBox(page).fill('Собрать КП');
  await ckButton(page).click();
  for (const text of ['Цены от поставщика', 'Фото зала', 'Условия доставки']) {
    await newItem(page).fill(text);
    await newItem(page).press('Enter');
  }
  const m = await page.evaluate(() => {
    const q = s => document.querySelector(s);
    const all = s => [...document.querySelectorAll(s)];
    const ed = q('.deal-compose .rich-editable');
    const style = getComputedStyle(ed);
    const submit = [...document.querySelectorAll('.deal-compose button')].find(
      b => b.textContent.trim() === 'Поставить',
    );
    return {
      textLeft: ed.getBoundingClientRect().x + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
      boxes: all('.deal-compose .ck-box').map(b => b.getBoundingClientRect().x),
      itemText: all('.deal-compose .ck-text, .deal-compose .ck-input').map(b => b.getBoundingClientRect().x),
      submitRight: submit.getBoundingClientRect().right,
      xRights: all('.deal-compose button.ck-x svg').map(s => s.getBoundingClientRect().right),
      rowHeights: all('.deal-compose .ck-row').map(b => b.getBoundingClientRect().height),
      small: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--control-h-sm')),
      toolbarRows: new Set(
        all('.deal-compose .rich-toolbar-buttons > *, .deal-compose .task-inline-meta > *').map(b =>
          Math.round(b.getBoundingClientRect().y + b.getBoundingClientRect().height / 2),
        ),
      ).size,
      border: style.borderLeftWidth,
    };
  });
  expect(m.border).toBe('0px'); // рамку рисует обёртка поля
  for (const x of m.boxes) expect(Math.abs(x - m.textLeft)).toBeLessThan(1.5);
  for (const x of m.itemText) expect(Math.abs(x - m.itemText[0])).toBeLessThan(1.5);
  for (const x of m.xRights) expect(Math.abs(x - m.submitRight)).toBeLessThanOrEqual(0.5);
  expect(m.xRights.length).toBe(3);
  for (const h of m.rowHeights) expect(Math.abs(h - m.small)).toBeLessThan(1);
  expect(m.toolbarRows).toBe(1);
});

test('пункты без текста держат форму открытой: щелчок мимо не сворачивает её', async ({ page, api }) => {
  await openForm(page, api);
  await ckButton(page).click();
  await newItem(page).fill('Цены');
  await newItem(page).press('Enter');
  const away = () => page.evaluate(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  await away();
  const form = page.locator('form.deal-compose');
  await expect(form).not.toHaveClass(/is-folded/);
  await expect(page.locator('.deal-compose .ck-row:not(.ck-new) .ck-text')).toHaveText(['Цены']);
  // пункт убрали — пустая форма снова сворачивается щелчком мимо
  await page.locator('.deal-compose .ck-row:not(.ck-new)').getByRole('button', { name: 'Убрать пункт' }).click();
  await away();
  await expect(form).toHaveClass(/is-folded/);
});
