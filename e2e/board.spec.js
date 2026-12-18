// Доска сделок: перенос карточки мышкой между этапами и в «Закрыто» (обязательная причина отказа).
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE, card, column, drag, lossDialog, massActions } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

test('карточка переезжает в соседний этап и остаётся там после перезагрузки', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Перенос');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');
  await expect(column(page, first.id).getByText(name)).toBeVisible();

  await drag(page, card(page, name), column(page, second.id));

  await expect(column(page, second.id).getByText(name)).toBeVisible();
  await expect(column(page, first.id).getByText(name)).toHaveCount(0);
  await expect(page.locator('body.board-dragging')).toHaveCount(0);
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(second.id);
  await page.reload();
  await expect(column(page, second.id).getByText(name)).toBeVisible();
});

test('перенос в «Закрыто» спрашивает причину; без причины сделка остаётся на месте', async ({ page, api }) => {
  const stages = await api.stages();
  const open = stages[0],
    lost = stages.find(stage => stage.kind === 'lost');
  const name = uniqueName('Отказ');
  const deal = await api.createDeal(name, open.id);
  await page.goto('/');

  await drag(page, card(page, name), column(page, lost.id));
  const dialog = lossDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialog).toBeHidden();
  await expect(column(page, open.id).getByText(name)).toBeVisible();
  expect((await api.deal(deal.id)).stage_id).toBe(open.id);

  await drag(page, card(page, name), column(page, lost.id));
  await expect(dialog).toBeVisible();
  const reason = dialog.getByRole('option').first();
  const reasonText = (await reason.innerText()).trim();
  await reason.click();
  await expect(dialog).toBeHidden();
  await expect(column(page, lost.id).getByText(name)).toBeVisible();
  await expect.poll(async () => (await api.deal(deal.id)).loss_reason).toBe(reasonText);
});

test('Esc во время переноса возвращает карточку на место', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Отмена переноса');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');
  const from = await card(page, name).boundingBox(),
    to = await column(page, second.id).boundingBox();
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, to.y + 120, { steps: 10 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(column(page, first.id).getByText(name)).toBeVisible();
  await expect(page.locator('body.board-dragging')).toHaveCount(0);
  expect((await api.deal(deal.id)).stage_id).toBe(first.id);
});

test('карточка ложится туда, где отпустили кнопку, даже если кадр анимации не успел', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Резкий бросок');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');
  // доска дорисована: карточка на месте, прежде чем снимать координаты (под нагрузкой колонки ещё сдвигались)
  await expect(card(page, name)).toBeVisible();
  const from = await card(page, name).boundingBox();
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 30, { steps: 3 });
  await expect(page.locator('body.board-dragging')).toHaveCount(1);
  const to = await column(page, second.id).boundingBox();
  // кадры анимации больше не приходят: доска не успевает пересчитать место вставки до отпускания
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.mouse.move(to.x + to.width / 2, to.y + 120);
  await page.mouse.up();
  await expect(column(page, second.id).getByText(name)).toBeVisible();
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(second.id);
});

test('массовая смена этапа: этап выбирается в нашем меню, без системного списка браузера', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Массово');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');
  await massActions(page, name);
  await page.getByRole('checkbox', { name: `Выбрать сделку ${name}` }).check();
  await page.getByRole('button', { name: 'изм. этап' }).click();
  await expect(page.locator('select')).toHaveCount(0);
  await page.getByRole('button', { name: 'Этап', exact: true }).click();
  await page.getByRole('listbox', { name: 'Этап' }).getByRole('option', { name: second.name, exact: true }).click();
  await page.getByRole('button', { name: 'Применить' }).click();
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(second.id);
});
