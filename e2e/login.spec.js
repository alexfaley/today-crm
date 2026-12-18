// Вход: неверный пароль — сообщение и остаёмся на форме; верный — попадаем на доску.
import { test, expect } from '@playwright/test';
import { E2E_USER } from '../scripts/e2e-user.mjs';

test('вход по почте и паролю', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill(E2E_USER.email);
  await page.getByLabel('Пароль').fill('неверный-пароль');
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.getByRole('alert')).toHaveText('Неверный email или пароль');

  await page.getByLabel('Пароль').fill(E2E_USER.password);
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Сделки' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'НОВАЯ ЗАЯВКА' })).toBeVisible();
});
