// Избранные воронки: флажок как у важной задачи, раздел «Избранное» сверху меню и выбора воронки,
// только если в нём есть воронки; свои избранные сотрудник переставляет мышью.
import { test, expect, uniqueName, drag } from './fixtures.js';

test('избранное: отметить, раздел сверху, порядок перетаскиванием, снять', async ({ page, api }) => {
  const f1 = uniqueName('Избранная'),
    f2 = uniqueName('Вторая');
  const p1 = await api.post('/api/pipelines', { name: f1 }),
    p2 = await api.post('/api/pipelines', { name: f2 });
  for (const id of await api.get('/api/pipeline-favorites'))
    await api.request.fetch(`/api/pipeline-favorites/${id}`, { method: 'DELETE' });
  try {
    await page.goto('/');
    const openMenu = () => page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
    await openMenu();
    const menu = page.locator('.pipeline-menu');
    await expect(menu.getByText('ИЗБРАННОЕ', { exact: true })).toHaveCount(0);

    const mark = async name => {
      await menu.locator('.pipeline-menu-all .pipeline-menu-row', { hasText: name }).first().hover();
      await page
        .getByRole('button', { name: `В избранное: ${name}` })
        .first()
        .click();
    };
    await mark(f1);
    await mark(f2);
    const favorites = menu.locator('.pipeline-menu-favorites');
    await expect(menu.getByText('ИЗБРАННОЕ', { exact: true })).toBeVisible();
    await expect(favorites.locator('.pipeline-menu-row')).toHaveText([f1, f2]);
    await expect.poll(() => api.get('/api/pipeline-favorites')).toEqual([p1.id, p2.id]);
    // и на своём месте с флажком
    await expect(menu.locator('.pipeline-menu-all .pipeline-menu-row.is-favorite', { hasText: f1 })).toBeVisible();

    // свой порядок: вторую — наверх
    await drag(
      page,
      favorites.locator('.pipeline-menu-row', { hasText: f2 }),
      favorites.locator('.pipeline-menu-row', { hasText: f1 }),
      { x: 40, y: 4 },
    );
    await expect.poll(() => api.get('/api/pipeline-favorites')).toEqual([p2.id, p1.id]);
    await expect(favorites.locator('.pipeline-menu-row')).toHaveText([f2, f1]);

    // выбор воронки в шапке: раздел «Избранное» сверху
    await page.mouse.move(1200, 600);
    await page.getByTitle('Выбрать воронку').first().click();
    const list = page.getByRole('listbox', { name: 'Воронки' });
    const text = await list.innerText();
    expect(text.indexOf('ИЗБРАННОЕ')).toBeGreaterThan(-1);
    expect(text.indexOf(f2)).toBeLessThan(text.indexOf('ВОРОНКИ', text.indexOf('ИЗБРАННОЕ') + 1));
    await page.keyboard.press('Escape');

    // снять отметки — раздела нет
    await openMenu();
    for (const name of [f1, f2]) {
      await favorites.locator('.pipeline-menu-row', { hasText: name }).hover();
      await page
        .getByRole('button', { name: `Убрать из избранного: ${name}` })
        .first()
        .click();
    }
    await expect(menu.getByText('ИЗБРАННОЕ', { exact: true })).toHaveCount(0);
    await expect.poll(() => api.get('/api/pipeline-favorites')).toEqual([]);
  } finally {
    for (const id of [p1.id, p2.id]) await api.request.fetch(`/api/pipeline-favorites/${id}`, { method: 'DELETE' });
  }
});
