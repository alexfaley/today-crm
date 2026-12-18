import { test, expect, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

test('владелец открывает Telegram из настроек и диалогов до первого подключения', async ({ page }) => {
  await page.setViewportSize(WIDE);
  let portal = true;
  await page.route('**/api/me', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: { ...json, telegram_portal: portal, chats: false, comms: { ...json.comms, channels: [] } },
    });
  });
  await page.route('**/telegram/', route =>
    route.fulfill({
      json:
        route.request().headers()['x-telegram-view'] === 'selected'
          ? []
          : { personal: { available: true, accounts: [] }, bot: { accounts: [] } },
    }),
  );
  await page.goto('/deals?pipeline=1');
  const menu = page.locator('.side nav');
  const link = menu.getByText('Telegram', { exact: true });
  await expect(link).toHaveCount(0);
  await menu.getByText('Диалоги').click();
  const sidebar = await menu.elementHandle();
  await expect(page.locator('.tg-history,.tg-batch')).toHaveCount(0);
  await expect(page.locator('a[href*=telegramDemo]')).toHaveCount(0);
  await page.getByRole('link', { name: 'Настроить Telegram' }).click();
  await expect(page).toHaveURL(/\/settings#telegram$/);
  await expect(page.locator('.tg-settings input[name=phone]')).toBeVisible();
  expect(await sidebar.evaluate(el => el.isConnected)).toBe(true);
  await page.goBack();
  await expect(page.locator('.dialogs-filters')).toBeVisible();
  await page.goto('/settings');
  await openSettingsSection(page, 'Telegram');
  await expect(page).toHaveURL(/\/settings#telegram$/);
  await openSettingsSection(page, 'Интеграции');
  const setup = page.getByRole('button', { name: 'Настроить Telegram' });
  await setup.click();
  await expect(page.locator('.tg-settings')).toBeVisible();
  // Старые закладки не должны включать фиктивные аккаунты и вымышленные сообщения.
  await page.goto('/settings?telegramDemo=1#telegram');
  await expect(page.locator('.tg-settings input[name=phone]')).toBeVisible();
  await expect(page.locator('.tg-settings article,.tg-demo,a[href*=telegramDemo]')).toHaveCount(0);
  await page.route('**/api/chats?*', route => route.fulfill({ json: [] }));
  await page.goto('/chats?telegramDemo=1');
  await expect(page.getByText('Здесь появятся новые сообщения и загруженная история.')).toBeVisible();
  await expect(page.locator('.dialogs-demo,.dialogs-row,.dialog-account,a[href*=telegramDemo]')).toHaveCount(0);
  await page.goto('/settings#telegram');
  portal = false;
  await page.reload();
  await openSettingsSection(page, 'Интеграции');
  await expect(link).toHaveCount(0);
  await expect(setup).toHaveCount(0);
  await expect(page.locator('.settings-nav').getByText('Telegram', { exact: true })).toHaveCount(0);
  await expect(menu.getByText('Диалоги')).toHaveCount(0);
});
