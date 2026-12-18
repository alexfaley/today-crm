// Значок «Скопировать» у значения поля (п. 9 замечаний Кости): телефон контакта в карточке сделки и бюджет уходят
// в буфер обмена. Буфер подменён в странице: WebKit не даёт тесту читать настоящий.
import { test, expect, uniqueName, uniquePhone } from './fixtures.js';
import { WIDE } from './board.js';

test('значок «Скопировать» кладёт значение поля в буфер обмена', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  await page.addInitScript(() => {
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => window.__copied.push(text) },
    });
  });
  const [first] = await api.stages();
  const mobile = uniquePhone();
  const contact = await api.post('/api/contacts', { name: uniqueName('Копия'), phone: mobile.input });
  const deal = await api.createDeal(uniqueName('Копирование'), first.id, { contact_id: contact.id, price: 150000 });

  await page.goto(`/deals/${deal.id}`);
  const phone = page.locator('.deal-contacts').getByRole('button', { name: 'Скопировать: Мобильный' });
  await phone.click();
  await expect(phone).toHaveAttribute('title', 'Скопировано');
  await page.getByRole('button', { name: 'Скопировать: Бюджет' }).click();
  expect(await page.evaluate(() => window.__copied)).toEqual([mobile.shown, '150000']);
});
