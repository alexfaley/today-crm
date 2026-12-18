// Отчёты: сделка в списках — настоящая ссылка («двойной щелчок на тачпаде» = контекстное меню
// «Открыть ссылку в новой вкладке», Cmd-щелчок, средняя кнопка). Обычный щелчок открывает карточку без перезагрузки.
import { test, expect, uniqueName } from './fixtures.js';

test('отчёты: сделка в панели цифры — ссылка на карточку, обычный щелчок открывает её в той же вкладке', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Ссылка отчёта'), stage.id);
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Директору' }).click();
  await page.locator('.rep-card strong .rep-drill-num').first().click();
  const panel = page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' });
  const link = panel.locator('a.rep-link').first();
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', /\/deals\/\d+$/);
  const id = (await link.getAttribute('href')).match(/(\d+)$/)[1];
  // Cmd-щелчок — поведение браузера (новая вкладка), текущая вкладка остаётся на отчёте
  await link.click({ modifiers: ['ControlOrMeta'] });
  await expect(page).toHaveURL(/\/reports/);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/deals/${id}$`));
  expect(deal.id).toBeTruthy();
});
