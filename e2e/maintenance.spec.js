// «Настройки → Обслуживание»: шкала диска сервера и еженедельное сжатие PNG в JPEG
import { test, expect, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

test('обслуживание: шкала диска и сжатие картинок с расписанием и запуском сейчас', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/settings');
  await openSettingsSection(page, 'Обслуживание');
  await expect(page.getByRole('heading', { name: 'Диск сервера' })).toBeVisible();
  const meter = page.getByRole('meter', { name: 'Диск сервера' });
  await expect(meter).toBeVisible();
  expect(Number(await meter.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
  await expect(page.getByText(/Занято .* из .* ГБ/)).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Сжатие картинок' })).toBeVisible();
  await expect(page.getByLabel('День недели сжатия')).toBeVisible();
  await page.getByRole('button', { name: 'Сжать сейчас' }).click();
  await expect.poll(async () => (await api.get('/api/maintenance')).compress.last?.at ?? null).not.toBeNull();
  await expect(page.getByText(/сжато \d+, освобождено/)).toBeVisible({ timeout: 10_000 });

  await page.getByRole('button', { name: 'Выключить' }).click();
  await expect.poll(async () => (await api.get('/api/maintenance')).compress.settings.enabled).toBe(false);
  await expect(page.getByLabel('День недели сжатия')).toHaveCount(0);
  await page.getByRole('button', { name: 'Включить' }).click();
  await expect.poll(async () => (await api.get('/api/maintenance')).compress.settings.enabled).toBe(true);
});

test('облако: вместо диска узла виден лимит компании и предупреждение', async ({ page }) => {
  await page.setViewportSize(WIDE);
  let free = 64 * 1024 ** 2;
  await page.route('**/api/maintenance', async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.now, { company_disk: true, disk_total: 1024 ** 3, disk_free: free });
    await route.fulfill({ response, json });
  });
  await page.goto('/settings');
  await openSettingsSection(page, 'Обслуживание');
  const meter = page.getByRole('meter', { name: 'Хранилище компании' });
  await expect(meter).toHaveAttribute('aria-valuenow', '93');
  await expect(page.getByText('Занято 960,0 МБ из 1 ГБ')).toBeVisible();
  await expect(page.getByText(/свободно 64,0 МБ/)).toBeVisible();
  await expect(page.getByText(/Место заканчивается/)).toBeVisible();
  free = 0;
  await page.reload();
  await openSettingsSection(page, 'Обслуживание');
  await expect(meter).toHaveAttribute('aria-valuenow', '100');
  await expect(page.getByText(/Хранилище заполнено/)).toBeVisible();
});
