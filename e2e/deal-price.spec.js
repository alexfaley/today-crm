// Бюджет сделки: пусто вместо нуля, маска «1 234 567 ₽», поле price.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('бюджет: пустое поле вместо нуля, цифры группами, сохраняется числом', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Бюджет'), first.id, { price: 0 });
  await page.goto(`/deals/${deal.id}`);
  // пустой бюджет спрятан под «ещё N», как остальные незаполненные поля
  await page.getByRole('button', { name: /^ещё \d+$/ }).click();
  await page.locator('.deal-inline-row', { hasText: 'Бюджет' }).getByTitle('Изменить: Бюджет').click();
  const input = page.getByRole('textbox', { name: 'Бюджет' });
  await expect(input).toHaveValue('');
  await input.pressSequentially('1234567');
  await expect(input).toHaveValue('1 234 567');
  await input.press('Backspace');
  await expect(input).toHaveValue('123 456');
  await input.pressSequentially('7');
  await input.press('Enter');
  await expect.poll(async () => (await api.deal(deal.id)).price).toBe(1234567);
  await expect(page.locator('.deal-inline-row', { hasText: 'Бюджет' })).toContainText('1 234 567 ₽');
});
