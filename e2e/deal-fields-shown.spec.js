// Поля «видно в сделке всегда»: галочка в «порядке полей» выносит поле из-под «ещё», снятая — убирает обратно.
import { test, expect, uniqueName } from './fixtures.js';

// настройка общая на всю CRM: сбрасываем до и после, чтобы не мешать соседним тестам
test.beforeEach(async ({ api }) => api.put('/api/deal-fields-shown', { keys: null }));
test.afterEach(async ({ api }) => api.put('/api/deal-fields-shown', { keys: null }));

test('пустое поле с галочкой видно в сделке сразу, без галочки — под «ещё»', async ({ page, api }) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Поля видно всегда'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  const fields = page.locator('.deal-inline-fields');
  const sourceLabel = fields.locator('.deal-inline-label', { hasText: /^Источник$/ });
  await expect(sourceLabel).toHaveCount(0);

  await page.getByRole('button', { name: 'порядок полей' }).click();
  const toggle = page.getByRole('button', { name: '«Источник»: показывать в сделке всегда' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Готово' }).click();
  await expect(sourceLabel).toHaveCount(1);
  expect(await api.get('/api/deal-fields-shown')).toContain('source');

  await page.getByRole('button', { name: 'порядок полей' }).click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Готово' }).click();
  await expect(sourceLabel).toHaveCount(0);
  await page.getByRole('button', { name: /^ещё \d+$/ }).click();
  await expect(sourceLabel).toHaveCount(1);
});

// Порядок в «Порядке полей» — тот же, что в карточке, вместе с Ответственным, Компанией,
// Должностью и Контактом; эти четыре всегда на виду. Должность — у основного контакта, правится прямо в сделке.
test('порядок полей совпадает с карточкой; Должность основного контакта видна всегда и правится', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const contact = await api.post('/api/contacts', { name: uniqueName('Контакт с должностью'), position: 'Маркетолог' });
  const deal = await api.createDeal(uniqueName('Порядок как в карточке'), stage.id, { contact_id: contact.id });
  const before = await api.get('/api/deal-field-order');
  await api.put('/api/deal-field-order', { keys: ['owner', 'company', 'position', 'contact', 'price'] });
  await api.put('/api/deal-fields-shown', { keys: ['price'] });
  try {
    await page.goto(`/deals/${deal.id}`);
    const labels = page.locator('.deal-inline-fields > .deal-inline-row > .deal-inline-label');
    await expect(labels).toHaveText(['Ответственный', 'Компания', 'Должность', 'Контакт', 'Бюджет']);

    await page.getByRole('button', { name: 'порядок полей' }).click();
    await expect(page.locator('.dfo-row .dfo-box > span').first()).toHaveText('Ответственный');
    await expect(page.getByRole('button', { name: '«Должность»: показывать в сделке всегда' })).toBeDisabled();
    await page.getByRole('button', { name: 'Готово' }).click();

    // должность правится в сделке и меняется у контакта
    const position = page.locator('.deal-inline-fields > .deal-inline-row').filter({
      has: page.locator('.deal-inline-label', { hasText: /^Должность$/ }),
    });
    await position.getByText('Маркетолог').click();
    const input = position.locator('input');
    await input.fill('Директор по маркетингу');
    await input.press('Enter');
    await expect(position).toContainText('Директор по маркетингу');
    expect((await api.get(`/api/contacts/${contact.id}`)).position).toBe('Директор по маркетингу');
  } finally {
    await api.put('/api/deal-field-order', { keys: before });
  }
});
