// Выбор даты в поле DateField, как рукой: открыть календарь, долистать до месяца, нажать день.
import { expect } from './fixtures.js';

const label = key => key.split('-').reverse().join('.');

export async function pickDate(page, fieldName, key) {
  await page.getByRole('button', { name: new RegExp(`^${fieldName}(:|$)`) }).click();
  const panel = page.getByRole('dialog', { name: fieldName });
  await expect(panel).toBeVisible();
  const day = panel.getByRole('button', { name: label(key), exact: true });
  for (let i = 0; i < 24 && !(await day.count()); i++) {
    const shown = await panel.locator('[data-day]').first().getAttribute('data-day');
    await panel.getByRole('button', { name: key < shown ? 'Предыдущий месяц' : 'Следующий месяц' }).click();
  }
  await day.click();
  await expect(panel).toBeHidden();
}
