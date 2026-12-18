// Общее правило всплывающих окон: щелчок мимо окна закрывает его (src/use-dismiss.js).
import { test, expect, uniqueName } from './fixtures.js';

// щелчок по пустому месту шапки страницы — мимо любого окна
const clickAway = page => page.locator('.top-actions').click({ position: { x: 2, y: 2 } });

test('подсказки поиска закрываются щелчком мимо', async ({ page, api }) => {
  const [stage] = await api.stages(0);
  const key = uniqueName('Мимо');
  await api.createDeal(`${key} сделка`, stage.id);
  await page.goto('/');
  await page.getByLabel('Поиск и фильтр').fill(key);
  const suggest = page.getByRole('listbox', { name: 'Подсказки поиска' });
  await expect(suggest.getByRole('option', { name: new RegExp(key) })).toBeVisible();
  await clickAway(page);
  await expect(suggest).toBeHidden();
  // снова щелчок в поле — подсказки на месте
  await page.getByLabel('Поиск и фильтр').click();
  await expect(suggest).toBeVisible();
});

test('меню «Ещё» и колонки списка закрываются щелчком мимо', async ({ page }) => {
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Импорт CSV' })).toBeVisible();
  await clickAway(page);
  await expect(page.getByRole('button', { name: 'Импорт CSV' })).toBeHidden();

  const columns = page.getByRole('dialog', { name: 'Колонки списка' }),
    configure = page.getByRole('button', { name: 'НАСТРОИТЬ' });
  await configure.click();
  await expect(columns).toBeVisible();
  await clickAway(page);
  await expect(columns).toBeHidden();
  // после щелчка мимо «НАСТРОИТЬ» снова открывает окно
  await configure.click();
  await expect(columns).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(columns).toBeHidden();
});
