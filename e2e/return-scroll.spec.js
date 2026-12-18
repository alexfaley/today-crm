// Возврат из сделки на то же место доски и списка.
import { test, expect, uniqueName } from './fixtures.js';
import { column } from './board.js';

async function bigColumn(api) {
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Возврат') });
  const [first] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const prefix = uniqueName('Место');
  for (let i = 0; i < 70; i++) await api.createDeal(`${prefix} ${String(i).padStart(2, '0')}`, first.id);
  return { pipeline, first, prefix };
}

test('доска: после сделки колонка стоит там же, где был щелчок, — и кнопкой в сделке, и «Назад» браузера', async ({
  page,
  api,
}) => {
  const { pipeline, first } = await bigColumn(api);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const body = column(page, first.id).locator('.column-body');
  await expect(column(page, first.id).locator('[data-board-item]').first()).toBeVisible();
  // долистать за первые 50 карточек: колонка догружается при прокрутке
  for (let i = 0; i < 6; i++) await body.evaluate(el => (el.scrollTop = el.scrollHeight));
  await expect(column(page, first.id).locator('[data-board-item]')).toHaveCount(70);
  await body.evaluate(el => (el.scrollTop = el.scrollHeight - el.clientHeight - 300));
  const before = await body.evaluate(el => el.scrollTop);
  expect(before).toBeGreaterThan(1000);
  const target = column(page, first.id).locator('[data-board-item]').nth(60);
  await target.scrollIntoViewIfNeeded();
  const at = await body.evaluate(el => el.scrollTop);
  await target.click();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  await page.getByTitle('К сделкам').click();
  await expect(body).toBeVisible();
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(at - 3);
  expect(await body.evaluate(el => el.scrollTop)).toBeLessThan(at + 3);

  await column(page, first.id).locator('[data-board-item]').nth(62).click();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  await page.goBack();
  await expect(body).toBeVisible();
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(at - 3);
});

test('список: после сделки список стоит на том же месте', async ({ page, api }) => {
  const { pipeline } = await bigColumn(api);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const views = page.getByRole('group', { name: 'Вид сделок' }).getByRole('button');
  await views.nth(1).click(); // вид «списком»
  const list = page.locator('.deal-list-page');
  await expect(list.getByRole('button', { name: /Место/ }).nth(20)).toBeVisible();
  await list.evaluate(el => (el.scrollTop = 600));
  const at = await list.evaluate(el => el.scrollTop);
  expect(at).toBeGreaterThan(300);
  await list.getByRole('button', { name: /Место/ }).nth(20).click();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  await page.getByTitle('К сделкам').click();
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(at - 3);
  await views.first().click(); // обратно на доску, как было
});

test('карточка, из которой вернулись, коротко мигает фоном', async ({ page, api }) => {
  const [stage] = await api.stages();
  const name = uniqueName('Мигание');
  await api.createDeal(name, stage.id);
  await page.goto(`/deals?pipeline=${stage.pipeline_id}`);
  const card = page.locator('[data-board-item]', { hasText: name });
  await card.click();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  await page.getByTitle('К сделкам').click();
  await expect(card).toHaveClass(/is-returned/);
  await expect(card).not.toHaveClass(/is-returned/, { timeout: 4000 });
});

test('палитра цвета тега в шапке сделки не обрезается краем панели', async ({ page, api }) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Палитра'), stage.id, { tags: 'ЛПР доп, тест' });
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-tag-name', { hasText: 'тест' }).first().click();
  const picker = page.getByRole('dialog', { name: 'Цвет тега «тест»' });
  await expect(picker).toBeVisible();
  const box = await picker.boundingBox();
  const view = page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  // палитра целиком видна: последняя кнопка нижнего ряда не перекрыта и кликабельна
  await expect(picker.getByRole('button', { name: 'Без цвета' })).toBeInViewport();
  await picker.getByRole('button', { name: 'Цвет #9b7b5a' }).click();
  await expect.poll(async () => (await api.get('/api/tag-colors'))['тест']).toBe('#9b7b5a');
  await api.put('/api/tag-colors', { tag: 'тест', color: '' });
});
