import { test, expect } from './fixtures.js';

const title = 'Плановые работы в CRM · 17 декабря, 02:00–02:30 мск';
const message = 'Обновим CRM. Возможны короткие перерывы в работе. Заранее сохраните изменения.';
const header = remaining_ms => Buffer.from(JSON.stringify({ id: 1, title, message, remaining_ms })).toString('base64');

test('работы: объявление появляется и отменяется в открытой вкладке', async ({ page }) => {
  await page.clock.install();
  let active = false,
    beats = 0;
  await page.route('**/api/me/presence', route => {
    beats++;
    return route.fulfill({ status: 204, headers: active ? { 'X-CRM-Notice': header(180000) } : {} });
  });
  await page.goto('/deals?pipeline=1');
  await expect(page.locator('.side nav')).toBeVisible();
  await expect.poll(() => beats).toBeGreaterThan(0);
  const banner = page.locator('.service-notice');
  await expect(banner).toHaveCount(0);
  active = true;
  await page.clock.fastForward(61000);
  await expect(banner).toContainText(title);
  await expect(banner).toContainText(message);
  active = false;
  await page.clock.fastForward(61000);
  await expect(banner).toHaveCount(0);
});

test.describe('телефон', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  test('срок объявления заканчивается даже без ответа сервера', async ({ page }) => {
    await page.clock.install();
    await page.route('**/api/me/presence', route =>
      route.fulfill({ status: 204, headers: { 'X-CRM-Notice': header(15000) } }),
    );
    await page.goto('/deals?pipeline=1');
    const banner = page.locator('.service-notice');
    await expect(banner).toContainText(message);
    expect(await banner.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.clock.fastForward(16000);
    await expect(banner).toHaveCount(0);
  });
});
