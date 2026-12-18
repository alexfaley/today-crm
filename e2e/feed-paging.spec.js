// Лента сделки и контакта: карточка приносит последние 100 изменений, более ранние встают по кнопке на том месте,
// где загруженные кончаются; самое первое изменение находится.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

test('лента сделки: ранние изменения по кнопке, ничего не теряется', async ({ page, api }) => {
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Длинная история'), first.id);
  for (let i = 1; i <= 110; i++) await api.patch(`/api/deals/${deal.id}`, { price: 1000 + i });
  const card = await api.deal(deal.id);
  expect(card.activity).toHaveLength(100);
  const left = card.activity_total - 100;
  expect(left).toBeGreaterThan(0);

  await page.goto(`/deals/${deal.id}`);
  const more = page.getByRole('button', { name: `Показать более ранние изменения: ещё ${left}` });
  await expect(more).toBeVisible();
  // первое изменение бюджета (1000 → 1001) ещё не загружено
  const firstChange = page.locator('.timeline-system').filter({ hasText: /1\s?001/ });
  await expect(firstChange).toHaveCount(0);
  await more.click();
  await expect(page.getByRole('button', { name: /Показать более ранние изменения/ })).toHaveCount(0);
  await expect(firstChange.first()).toBeAttached();
  // все изменения на месте: в «Изменения» столько строк, сколько событий в базе (кроме заметок и выполненных задач)
  const all = await api.get(`/api/deals/${deal.id}/activity?limit=500`);
  await page.getByRole('button', { name: 'Фильтр истории' }).click();
  await page.getByRole('menuitemradio', { name: 'Изменения' }).click();
  await expect(page.locator('.timeline-system')).toHaveCount(
    all.filter(a => a.event !== 'Добавлена заметка' && !a.event.startsWith('Задача выполнена:')).length,
  );
});
