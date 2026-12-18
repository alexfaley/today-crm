// Колонки списка «Все сделки» прямо в заголовке: крестик убирает колонку, «+» добавляет,
// за ручку колонку переносят, край тянет ширину; всё запоминается у пользователя и видно после перезагрузки.
import { test, expect, uniqueName } from './fixtures.js';

const heads = page => page.locator('.deal-list-head .deal-list-th');
const order = page => heads(page).evaluateAll(cells => cells.map(cell => cell.dataset.column));

test('заголовок таблицы сделок: убрать, добавить, перенести колонку и сменить ширину — запоминается', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.request.put('/api/me/deal-columns', {
    data: { columns: ['name', 'contact', 'company', 'stage', 'price'], widths: {} },
  });
  await page.goto('/deals/all');
  await expect(heads(page)).toHaveCount(5);

  // убрать «Компанию контакта»
  await heads(page).filter({ hasText: 'КОМПАНИЯ КОНТАКТА' }).hover();
  await page.getByRole('button', { name: 'Убрать колонку: КОМПАНИЯ КОНТАКТА' }).click();
  await expect.poll(() => order(page)).toEqual(['name', 'contact', 'stage', 'price']);

  // добавить «Ответственного» — встаёт в конец
  await page.getByRole('button', { name: 'Добавить колонку' }).click();
  await page.getByRole('menuitem', { name: 'ОТВЕТСТВЕННЫЙ' }).click();
  await expect.poll(() => order(page)).toEqual(['name', 'contact', 'stage', 'price', 'owner']);

  // перенести «Ответственного» за ручку перед «Основным контактом»
  const owner = heads(page).filter({ hasText: 'ОТВЕТСТВЕННЫЙ' });
  await owner.hover();
  const grip = await owner.locator('.deal-list-grip').boundingBox();
  const target = await heads(page).filter({ hasText: 'ОСНОВНОЙ КОНТАКТ' }).boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + 10, target.y + target.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => order(page)).toEqual(['name', 'owner', 'contact', 'stage', 'price']);

  // ширина «Основного контакта»: тянем край на 120 px вправо
  const contact = heads(page).filter({ hasText: 'ОСНОВНОЙ КОНТАКТ' });
  const before = (await contact.boundingBox()).width;
  const edge = await contact.locator('.deal-list-resize').boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 10);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 120, edge.y + 10, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await contact.boundingBox()).width).toBeGreaterThan(before + 100);
  await expect
    .poll(async () => (await (await page.request.get('/api/me/deal-columns')).json()).widths.contact)
    .toBeGreaterThan(before + 100);

  // после перезагрузки всё на месте
  await page.reload();
  await expect.poll(() => order(page)).toEqual(['name', 'owner', 'contact', 'stage', 'price']);
  await expect.poll(async () => (await contact.boundingBox()).width).toBeGreaterThan(before + 100);

  // двойной щелчок по краю — ширина по умолчанию
  const edge2 = await contact.locator('.deal-list-resize').boundingBox();
  await page.mouse.dblclick(edge2.x + edge2.width / 2, edge2.y + 10);
  await expect
    .poll(async () => (await (await page.request.get('/api/me/deal-columns')).json()).widths.contact)
    .toBeUndefined();
});

// В «Дате изменения» — дата и время ЧЧ:ММ по часам пользователя (в базе время UTC)
test('дата изменения в списке сделок — с временем по часам пользователя', async ({ page, api }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Время изменения'), stage.id);
  await page.request.put('/api/me/deal-columns', { data: { columns: ['name', 'updated'], widths: {} } });
  const saved = await api.deal(deal.id);
  const expected = await page.evaluate(value => {
    const d = new Date(value.replace(' ', 'T') + 'Z');
    return `${d.toLocaleDateString('ru-RU')} ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
  }, saved.updated_at);
  await page.goto('/deals/all');
  const row = page.locator(`[data-deal-row="${deal.id}"]`);
  await expect(row).toContainText(expected);
  expect(expected).toMatch(/^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/);
});
