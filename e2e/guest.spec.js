// Роли: гость от приглашения до закрытых дверей одной историей. Администратор в
// «Пользователях» создаёт ссылку для гостевой роли с отчётом «Директору»; гость открывает её в чистом окне, заводит
// вход и видит только свою воронку: меню «Сделки», «Отчёты», срок доступа внизу, в «Отчётах» одну вкладку, в «Настройках»
// личный блок. Чужая воронка для него не существует. Администратор видит «Принято» и отзывает второе приглашение.
// Отдельные части — invites.spec.js, guest-menu.spec.js, guest-deal.spec.js. Нужен сервер с TODAY_CRM_GUESTS=1
// (его включает playwright.config.js).
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const NOT_ACTIVE = 'Приглашение не действует. Попросите новую ссылку у того, кто вас пригласил.';

test('гость: приглашение, вход, только своя воронка; отзыв второй ссылки', async ({ page, api, browser }) => {
  test.skip(!(await api.get('/api/settings')).guests, 'гости выключены: сервер e2e без TODAY_CRM_GUESTS=1');
  const base = (await api.get('/api/roles')).find(r => r.builtin === 'guest');
  const roleName = uniqueName('Гость с отчётом');
  await api.post('/api/roles', { copy_of: base.id, name: roleName, rights: ['reports.ceo', 'see.notes'] });
  const sales = await api.post('/api/pipelines', { name: uniqueName('Продажи') });
  const other = await api.post('/api/pipelines', { name: uniqueName('Чужая воронка') });
  const [salesStage] = await api.get(`/api/stages?pipeline_id=${sales.id}`);
  const [otherStage] = await api.get(`/api/stages?pipeline_id=${other.id}`);
  const dealName = uniqueName('Сделка Ромашки');
  await api.createDeal(dealName, salesStage.id);
  const hiddenName = uniqueName('Чужая сделка');
  const hidden = await api.createDeal(hiddenName, otherStage.id);

  // администратор: «Пригласить гостя»
  const note = uniqueName('ООО Ромашка');
  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  await page.getByRole('button', { name: 'Пригласить гостя' }).click();
  const dialog = page.getByRole('dialog', { name: 'Пригласить гостя' });
  await dialog.getByLabel('Для кого').fill(note);
  await dialog.getByRole('button', { name: 'Роль', exact: true }).click();
  await page.getByRole('option', { name: roleName }).click();
  await dialog.locator('.rep-pick').getByRole('button').first().click();
  await dialog.getByRole('option', { name: sales.name }).click();
  await dialog.locator('.rep-scrim').click({ position: { x: 5, y: 5 } });
  await dialog.getByRole('button', { name: '14 дней', exact: true }).click();
  await dialog.getByRole('button', { name: 'Создать ссылку' }).click();
  const link = await dialog.getByLabel('Ссылка приглашения').inputValue();
  expect(link).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);
  await dialog.getByRole('button', { name: 'Готово' }).click();

  // гость: чистое окно, ссылка, вход
  const context = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  try {
    const guest = await context.newPage();
    const guestName = uniqueName('Гость');
    const email = `guest-${Date.now().toString(36)}${process.pid}@example.test`;
    await guest.goto(link);
    await guest.getByLabel('Имя').fill(guestName);
    await guest.getByLabel('Email').fill(email);
    await guest.getByLabel('Пароль').fill('guest-story-password');
    await guest.getByRole('button', { name: 'Войти' }).click();
    await expect(guest.locator('.auth-card')).toHaveCount(0);
    await expect(guest).not.toHaveURL(/\/invite\//);

    // доска «Продажи»
    await guest.goto(`/deals?pipeline=${sales.id}`);
    await expect(guest.locator('.deal-card', { hasText: dealName })).toBeVisible();
    const nav = guest.locator('.side nav');
    await expect(nav.getByRole('link', { name: 'Сделки' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Отчёты' })).toBeVisible();
    await expect(guest.locator('.side-guest-term')).toHaveText(/^Гостевой доступ до \d+ [а-я]+( \d{4})?$/);
    for (const hiddenItem of ['Задачи', 'База', 'Входящие'])
      await expect(nav.getByRole('link', { name: hiddenItem, exact: true })).toHaveCount(0);

    // «Отчёты»: одна вкладка «Директору»
    await guest.goto('/reports');
    const tabs = guest.getByRole('tablist').first().getByRole('tab');
    await expect(tabs).toHaveText(['Директору']);

    // чужая воронка и чужая сделка: как будто их нет
    expect((await guest.request.get(`/api/deals/${hidden.id}`)).status()).toBe(404);
    await guest.goto(`/deals/${hidden.id}`);
    await expect(guest.getByText(hiddenName)).toHaveCount(0);
    await expect(guest.getByText(/не найден/i).first()).toBeVisible();

    // «Настройки»: пароль, язык, тема
    await guest.goto('/settings');
    await expect(guest.getByRole('heading', { name: 'Пароль' })).toBeVisible();
    await expect(guest.getByLabel('Мой язык')).toBeVisible();
    await expect(guest.getByRole('group', { name: 'Тема оформления' })).toBeVisible();

    // администратор: «Принято», рядом отзыв второй ссылки
    const roleId = (await api.get('/api/roles')).find(r => r.name === roleName).id;
    const secondNote = uniqueName('Второй');
    const second = await api.post('/api/invites', {
      note: secondNote,
      role_id: roleId,
      pipeline_ids: [sales.id],
      access: { days: 7 },
    });
    await page.reload();
    await openSettingsSection(page, 'Пользователи');
    const row = page.locator('.invite-table tbody tr').filter({ hasText: note });
    await expect(row).toContainText('Принято');
    const secondRow = page.locator('.invite-table tbody tr').filter({ hasText: secondNote });
    await secondRow.getByRole('button', { name: 'Отозвать' }).click();
    await secondRow.getByRole('button', { name: 'Точно отозвать?' }).click();
    await expect(secondRow).toContainText('Отозвано');

    const fresh = await browser.newContext({ locale: 'ru-RU' });
    try {
      const page2 = await fresh.newPage();
      await page2.goto(new URL(second.path, page.url()).href);
      await expect(page2.getByRole('alert')).toHaveText(NOT_ACTIVE);
    } finally {
      await fresh.close();
    }
  } finally {
    await context.close();
  }
});
