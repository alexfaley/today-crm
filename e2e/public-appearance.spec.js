import { test, expect } from '@playwright/test';

test('Публичная форма использует логотип и тему CRM при загрузке, ошибке и после отправки', async ({ page }) => {
  const token = 'c'.repeat(48);
  let failed = true;
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 375, height: 800 });
  await page.route('**/api/public/forms/' + token, route =>
    route.fulfill(
      failed ? { status: 404, json: { error: 'Форма недоступна' } } : { json: { title: 'Заявка на консультацию' } },
    ),
  );
  await page.goto('/forms/' + token);
  const logo = page.getByRole('img', { name: 'today CRM' });
  await expect(page.getByRole('heading', { name: 'Форма недоступна' })).toBeVisible();
  await expect(logo).toBeVisible();
  const card = page.locator('.public-form-card');
  await expect(card).toHaveCSS('background-color', 'rgb(44, 47, 51)');
  failed = false;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Заявка на консультацию' })).toBeVisible();
  await expect(logo).toBeVisible();
  await expect(card).toHaveCSS('background-color', 'rgb(44, 47, 51)');
  if (process.env.TG_SHOTS)
    await page.screenshot({ path: process.env.TG_SHOTS + '/public.png', scale: 'css', fullPage: true });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.getByLabel('Ваше имя').fill('Анна');
  await page.locator('input[type=email]').fill('anna@example.test');
  await page.getByRole('button', { name: /Отправить/i }).click();
  await expect(page.getByRole('heading', { name: 'Заявка отправлена' })).toBeVisible();
  await expect(logo).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
