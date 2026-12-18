// «Помощь с настройкой»: кнопка со значком Telegram в шапке каждой страницы настроек,
// ведёт в Telegram автора
import { test, expect, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

test('настройки: кнопка «Помощь с настройкой» на каждой странице', async ({ page }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/settings');
  const help = page.locator('.settings-toolbar').getByRole('link', { name: 'Помощь с настройкой' });
  for (const section of ['Общие настройки', 'Пользователи', 'Воронки и этапы', 'Интеграции', 'Поддержать проект']) {
    await openSettingsSection(page, section);
    await expect(help, section).toBeVisible();
    await expect(help).toHaveAttribute('href', 'https://t.me/tgcrafter');
    await expect(help).toHaveAttribute('target', '_blank');
    await expect(help.locator('svg.pg-telegram')).toBeVisible();
  }
});

// меню настроек по папкам: пять папок, открыта папка текущего раздела, «Поддержать проект»
// отдельной строкой, «Значков» в меню нет; название в шапке ведёт на промо-сайт
test('настройки: разделы в папках, без «Значков», название — ссылка на промо-сайт', async ({ page }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/settings');
  const nav = page.locator('.settings-nav');
  await expect(nav.locator('.settings-folder')).toHaveText(['Аккаунт', 'Команда', 'Сделки', 'Данные', /^Система/]);
  await expect(nav.locator('.settings-folder', { hasText: 'Аккаунт' })).toHaveAttribute('aria-expanded', 'true');
  await expect(nav.locator('.settings-folder', { hasText: 'Сделки' })).toHaveAttribute('aria-expanded', 'false');
  await expect(nav.getByRole('button', { name: 'Поля', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('button', { name: 'Значки' })).toHaveCount(0);
  await expect(nav.getByRole('button', { name: /^Поддержать проект/ })).toBeVisible();
  // раскрыть и свернуть папку
  const deals = nav.locator('.settings-folder', { hasText: 'Сделки' });
  await deals.click();
  await expect(nav.getByRole('button', { name: 'Поля', exact: true })).toBeVisible();
  await deals.click();
  await expect(nav.getByRole('button', { name: 'Поля', exact: true })).toHaveCount(0);
  // раздел в другой папке: её папка раскрывается, заголовок раздела в шапке
  await openSettingsSection(page, 'Корзина');
  await expect(page.locator('.settings-toolbar strong')).toHaveText('КОРЗИНА');
  await expect(nav.locator('.settings-folder', { hasText: 'Данные' })).toHaveAttribute('aria-expanded', 'true');
  // название аккаунта — ссылка на промо-сайт
  await expect(page.locator('.settings-account')).toHaveAttribute('href', 'https://today-crm.ru');
  // каталог значков — по адресу
  await page.goto('/deals');
  await page.goto('/settings#icons');
  await expect(page.locator('.settings-toolbar strong')).toHaveText('ЗНАЧКИ');
});
