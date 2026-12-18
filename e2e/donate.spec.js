// «Поддержать проект» в настройках: раздел виден в списке разделов и открывается
import { test, expect, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

test('настройки: раздел «Поддержать проект»', async ({ page }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/settings');
  await openSettingsSection(page, 'Поддержать проект');
  await expect(page.getByRole('heading', { name: 'Поддержать проект' }).last()).toBeVisible();
  await expect(page.getByText('today CRM бесплатна для всех и навсегда')).toBeVisible();
  // три сбора CloudTips: на водку, на отпуск, на развитие проекта
  const links = page.locator('.donate-tile a[href^="https://pay.cloudtips.ru/p/"]');
  await expect(links).toHaveCount(3);
  await expect(page.locator('.donate-tile.is-vacation').getByRole('heading', { name: 'На отпуск' })).toBeVisible();
  await expect(page.locator('.donate-tile-qr')).toHaveCount(3);
  // строка авторства и исходный код (NOTICE, условие 7(b); AGPLv3, раздел 13)
  const author = page.locator('.donate-author');
  await expect(author).toHaveText('today CRM — разработка today agency, today-agency.ru · Исходный код');
  await expect(author.getByRole('link', { name: 'today-agency.ru' })).toHaveAttribute(
    'href',
    'https://today-agency.ru',
  );
  await expect(author.getByRole('link', { name: 'Исходный код' })).toHaveAttribute('href', /^https:\/\/github\.com\//);
  // отзыв — в Telegram автора
  await expect(page.getByRole('link', { name: 'Написать в Telegram' })).toHaveAttribute(
    'href',
    'https://t.me/tgcrafter',
  );
});

// По графику (неделя, 1, 3, 6 мес., год, дальше каждые полгода) у администратора красная цифра
// в главном меню; настройки открываются на «Поддержать проект», и цифра гаснет до следующего срока
test('напоминание о поддержке: красная цифра, раздел открывается сам и гасит её', async ({ page }) => {
  await page.setViewportSize(WIDE);
  let due = true,
    seen = 0;
  await page.route('**/api/notifications', route => route.fulfill({ json: [] }));
  await page.route('**/api/me/donate-reminder', route =>
    route.fulfill({ json: due ? { due, months: 1, team: 5 } : { due } }),
  );
  await page.route('**/api/me/donate-reminder/seen', route => {
    seen++;
    due = false;
    return route.fulfill({ json: { due: false } });
  });
  await page.goto('/deals');
  const badge = page.locator('.nav-badge[title="Уведомления"]');
  await expect(badge).toHaveText('1');
  await page.goto('/settings');
  await expect(page.locator('.settings-nav button.active')).toHaveText(/Поддержать проект/);
  await expect.poll(() => seen).toBe(1);
  await expect(badge).toHaveCount(0);
});

// окно в срок напоминания
test('приветственное окно: «Вы с нами уже месяц», сборы с QR, «Напомнить позже» гасит напоминание', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  let due = true,
    seen = 0;
  await page.route('**/api/notifications', route => route.fulfill({ json: [] }));
  await page.route('**/api/me/donate-reminder', route =>
    route.fulfill({ json: due ? { due, months: 1, team: 5 } : { due } }),
  );
  await page.route('**/api/me/donate-reminder/seen', route => {
    seen++;
    due = false;
    return route.fulfill({ json: { due: false } });
  });
  await page.goto('/deals');
  const dialog = page.getByRole('dialog', { name: 'Вы с нами уже месяц' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('В today CRM работает 5 сотрудников, и никто не платит за них каждый месяц.'),
  ).toBeVisible();
  await expect(dialog.locator('.donate-qr.is-small')).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Напомнить позже' }).click();
  await expect.poll(() => seen).toBe(1);
  await expect(dialog).toBeHidden();
  await expect(page.locator('.nav-badge[title="Уведомления"]')).toHaveCount(0);
});

// просьба без кнопок «поделиться», звезда на GitHub; через 2 недели после установки
// красная цифра у всех сотрудников, гаснет при открытии раздела
test('«Расскажите о нас»: просьба, звезда на GitHub, напоминание гаснет при просмотре', async ({ page }) => {
  await page.setViewportSize(WIDE);
  let due = true,
    seen = 0;
  await page.route('**/api/notifications', route => route.fulfill({ json: [] }));
  await page.route('**/api/me/donate-reminder', route => route.fulfill({ json: { due: false } }));
  await page.route('**/api/me/share-reminder', route => route.fulfill({ json: { due } }));
  await page.route('**/api/me/share-reminder/seen', route => {
    seen++;
    due = false;
    return route.fulfill({ json: { due: false } });
  });
  await page.goto('/deals');
  const badge = page.locator('.nav-badge[title="Уведомления"]');
  await expect(badge).toHaveText('1');
  await page.goto('/settings');
  await expect(page.locator('.settings-nav button.active')).toHaveText(/Поддержать проект/);
  await expect.poll(() => seen).toBe(1);
  await expect(badge).toHaveCount(0);

  const block = page.locator('.donate-share');
  await expect(block.getByRole('heading', { name: 'Расскажите о нас' })).toBeVisible();
  await expect(block.getByRole('link', { name: 'Поставить звезду' })).toHaveAttribute(
    'href',
    /^https:\/\/github\.com\//,
  );
  // кнопок «поделиться» нет
  await expect(block.getByRole('link', { name: /Поделиться|Share/ })).toHaveCount(0);
  // «Ваша идея — ваше имя» и отзыв — одна тёмная карточка с одной кнопкой Telegram; кадр кода виден сразу,
  // щелчок открывает его целиком, Esc закрывает
  const idea = page.locator('.donate-idea');
  await expect(idea.getByRole('heading', { name: 'Ваша идея — ваше имя' })).toBeVisible();
  await expect(idea.getByRole('link', { name: 'Написать в Telegram' })).toHaveAttribute(
    'href',
    'https://t.me/tgcrafter',
  );
  await idea.getByRole('button', { name: 'Как это выглядит' }).click();
  const shot = page.getByRole('dialog', { name: 'Как это выглядит' });
  await expect(shot.getByRole('img')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shot).toBeHidden();
});
