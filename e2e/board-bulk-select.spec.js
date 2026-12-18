// Массовые действия на доске: щелчок по карточке ставит флажок, сделка не открывается, перенос выключен.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE, card, column, drag, massActions } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

const pick = (page, id) => page.locator(`[data-deal="${id}"]`);
const check = (page, name) => page.getByRole('checkbox', { name: `Выбрать сделку ${name}` });

test('щелчок по карточке выбирает сделку: не открывает её, не двигает, курсор «палец»', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const names = [uniqueName('Выбор А'), uniqueName('Выбор Б'), uniqueName('Выбор В')];
  const deals = [];
  for (const name of names) deals.push(await api.createDeal(name, first.id));
  await api.post('/api/tasks', {
    title: 'Позвонить',
    deal_id: deals[0].id,
    due_at: new Date(Date.now() + 864e5 * 3).toISOString(),
  });
  await page.goto(`/deals?pipeline=${first.pipeline_id}`);
  await massActions(page, names[0]);
  const url = page.url();

  // по названию и по пустому месту карточки
  await pick(page, deals[0].id)
    .locator('.card-data-row')
    .first()
    .click({ position: { x: 4, y: 4 } });
  await expect(check(page, names[0])).toBeChecked();
  expect(page.url()).toBe(url);
  await pick(page, deals[0].id)
    .locator('.card-data-row')
    .first()
    .click({ position: { x: 4, y: 4 } });
  await expect(check(page, names[0])).not.toBeChecked();
  const box = await pick(page, deals[1].id).boundingBox();
  await page.mouse.click(box.x + box.width - 6, box.y + box.height - 4);
  await expect(check(page, names[1])).toBeChecked();
  expect(page.url()).toBe(url);

  // курсор «палец», при нажатии не «схвачено»
  const cursor = () => pick(page, deals[2].id).evaluate(el => getComputedStyle(el).cursor);
  await pick(page, deals[2].id).hover({ position: { x: 4, y: 4 } });
  expect(await cursor()).toBe('pointer');
  await page.mouse.down();
  expect(await cursor()).toBe('pointer');
  await page.mouse.up();
  await expect(check(page, names[2])).toBeChecked();
  await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 2');

  // клавиатура
  await pick(page, deals[2].id).focus();
  await page.keyboard.press('Enter');
  await expect(check(page, names[2])).not.toBeChecked();
  await page.keyboard.press(' ');
  await expect(check(page, names[2])).toBeChecked();
  await check(page, names[0]).check();
  await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 3');

  // статус задач только выбирает
  await check(page, names[0]).uncheck();
  await pick(page, deals[0].id).locator('.card-task-status').click();
  await expect(check(page, names[0])).toBeChecked();
  await expect(page.locator('.quick-panel, .quick-window')).toHaveCount(0);
  expect(page.url()).toBe(url);

  // перенос выключен
  await drag(page, pick(page, deals[1].id), column(page, second.id));
  await expect(column(page, first.id).getByText(names[1])).toBeVisible();
  await expect(column(page, second.id).getByText(names[1])).toHaveCount(0);
  expect((await api.deal(deals[1].id)).stage_id).toBe(first.id);
  await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 3');
});

test('вне массового режима карточка открывается и переносится как раньше', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Обычный режим');
  const deal = await api.createDeal(name, first.id);
  await page.goto(`/deals?pipeline=${first.pipeline_id}`);
  await massActions(page, name);
  await page.locator('.tc-bulk-close').click();
  await expect(check(page, name)).toHaveCount(0);
  await pick(page, deal.id).hover();
  expect(await pick(page, deal.id).evaluate(el => getComputedStyle(el).cursor)).toBe('grab');
  await drag(page, card(page, name), column(page, second.id));
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(second.id);
  await card(page, name).click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}|deal=${deal.id}`));
});

test('название сделки открывает её, «назад» возвращает доску с теми же отмеченными карточками', async ({
  page,
  api,
}) => {
  const [first] = await api.stages();
  const names = [1, 2, 3, 4].map(i => uniqueName('Возврат ' + i));
  const deals = [];
  for (const name of names) deals.push(await api.createDeal(name, first.id));
  await page.goto(`/deals?pipeline=${first.pipeline_id}`);
  await massActions(page, names[0]);
  for (const d of deals.slice(0, 3))
    await pick(page, d.id)
      .locator('.card-data-row')
      .first()
      .click({ position: { x: 4, y: 4 } });
  await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 3');
  const board = page.url();

  for (const back of [() => page.goBack(), () => page.getByTitle('К сделкам').click()]) {
    await pick(page, deals[3].id).locator('.card-title').click();
    await expect(page).toHaveURL(new RegExp(`/deals/${deals[3].id}`));
    await back();
    await expect(page).toHaveURL(board);
    for (const name of names.slice(0, 3)) await expect(check(page, name)).toBeChecked();
    await expect(check(page, names[3])).not.toBeChecked();
    await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 3');
  }
});
