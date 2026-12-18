// Права, этап 4: окно «Пригласить гостя», список «Приглашения» и страница /invite/<токен>.
// Администратор создаёт ссылку, видит её один раз и в списке «Действует»; гость по ссылке без входа заводит учётку
// и сразу входит; отозванная ссылка показывает «Приглашение не действует». Нужен сервер с TODAY_CRM_GUESTS=1
// (без него кнопки нет и тесты пропускаются).
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const shots = process.env.INVITE_SCREENSHOTS;
let mailNo = 0;
const email = () => `invite-${Date.now().toString(36)}${process.pid}${mailNo++}@example.test`;

test.beforeEach(async ({ api }) => {
  test.skip(!(await api.get('/api/settings')).guests, 'гости выключены: сервер e2e без TODAY_CRM_GUESTS=1');
});

const openUsers = async page => {
  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  await expect(page.getByRole('button', { name: 'Пригласить гостя' })).toBeVisible();
};
const inviteRow = (page, note) => page.locator('.invite-table tbody tr').filter({ hasText: note });

test('приглашение: ссылка один раз, гость входит по ней, в списке «Принято»', async ({ page, api, browser }, info) => {
  const pipelines = await api.pipelines();
  const note = uniqueName('Клиент');
  await openUsers(page);
  await page.getByRole('button', { name: 'Пригласить гостя' }).click();
  const dialog = page.getByRole('dialog', { name: 'Пригласить гостя' });
  await dialog.getByLabel('Для кого').fill(note);
  // без воронки ссылку не создать
  await expect(dialog.getByRole('button', { name: 'Создать ссылку' })).toBeDisabled();
  await dialog.locator('.rep-pick').getByRole('button').first().click();
  await dialog.getByRole('option', { name: pipelines[0].name }).click();
  await dialog.locator('.rep-scrim').click({ position: { x: 5, y: 5 } });
  await dialog.getByRole('button', { name: '30 дней', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '30 дней', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // «Дата» открывает поле даты, без даты ссылку не создать
  await dialog.getByRole('button', { name: 'Дата', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Создать ссылку' })).toBeDisabled();
  await dialog.getByRole('button', { name: '30 дней', exact: true }).click();
  if (shots && info.project.name === 'chromium') await page.screenshot({ path: `${shots}/invite-dialog-form.png` });
  await dialog.getByRole('button', { name: 'Создать ссылку' }).click();

  const field = dialog.getByLabel('Ссылка приглашения');
  await expect(field).toHaveValue(/\/invite\/[A-Za-z0-9_-]{43}$/);
  // срок ссылки — из ответа сервера (неделя или раньше при доступе «до даты»), время московское
  await expect(dialog).toContainText(
    /Ссылка одноразовая и действует до \d{1,2} [а-я]+(?: \d{4} г\.)?,? (?:в )?\d{2}:\d{2} \(МСК\)\. Покажем её только сейчас\./,
  );
  const link = await field.inputValue();
  if (shots && info.project.name === 'chromium') await page.screenshot({ path: `${shots}/invite-dialog.png` });
  await dialog.getByRole('button', { name: 'Готово' }).click();
  await expect(dialog).toHaveCount(0);

  const row = inviteRow(page, note);
  await expect(row).toContainText('Гость');
  await expect(row).toContainText(pipelines[0].name);
  await expect(row).toContainText('30 дней');
  await expect(row).toContainText('Действует');
  await expect(row).toContainText('Тест Автотестов');
  await expect(row.getByRole('button', { name: 'Отозвать' })).toBeVisible();
  // токена в списке нет
  const listed = (await api.get('/api/invites')).find(i => i.note === note);
  expect(JSON.stringify(listed)).not.toContain(link.split('/invite/')[1]);

  // гость: новый браузер без входа
  const guestContext = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  try {
    const guest = await guestContext.newPage();
    await guest.goto(link);
    await expect(guest.getByRole('heading', { name: /^Вас пригласили в / })).toBeVisible();
    if (shots && info.project.name === 'chromium') await guest.screenshot({ path: `${shots}/invite-page.png` });
    const name = uniqueName('Гость');
    await guest.getByLabel('Имя').fill(name);
    await guest.getByLabel('Email').fill(email());
    await guest.getByLabel('Пароль').fill('guest-password-1');
    await guest.getByRole('button', { name: 'Войти' }).click();
    // вошёл: страница приглашения ушла, адрес — CRM
    await expect(guest.locator('.auth-card')).toHaveCount(0);
    await expect(guest).not.toHaveURL(/\/invite\//);
    const me = await (await guest.request.get(new URL('/api/me', link).href)).json();
    expect(me.name).toBe(name);
    expect(me.role_kind).toBe('guest');

    // ссылка одноразовая: второй раз — «не действует»
    await guestContext.clearCookies();
    await guest.goto(link);
    await expect(guest.getByRole('alert')).toHaveText(
      'Приглашение не действует. Попросите новую ссылку у того, кто вас пригласил.',
    );

    await page.reload();
    await openSettingsSection(page, 'Пользователи');
    await expect(inviteRow(page, note)).toContainText('Принято');
    await expect(inviteRow(page, note)).toContainText(`Гость: ${name}`);
    await expect(inviteRow(page, note).getByRole('button', { name: 'Отозвать' })).toHaveCount(0);
  } finally {
    await guestContext.close();
  }
});

test('отзыв: «Отозвать» → «Точно отозвать?», статус «Отозвано», ссылка не действует', async ({
  page,
  api,
  browser,
}) => {
  const pipelines = await api.pipelines();
  const role = (await api.get('/api/roles')).find(r => r.kind === 'guest');
  const note = uniqueName('Консультант');
  const created = await api.post('/api/invites', {
    note,
    role_id: role.id,
    pipeline_ids: [pipelines[0].id],
    access: { forever: true },
  });
  await openUsers(page);
  const row = inviteRow(page, note);
  await expect(row).toContainText('Бессрочно');
  await row.getByRole('button', { name: 'Отозвать' }).click();
  await row.getByRole('button', { name: 'Точно отозвать?' }).click();
  await expect(row).toContainText('Отозвано');
  await expect(row.getByRole('button')).toHaveCount(0);

  const guestContext = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Europe/Moscow' });
  try {
    const guest = await guestContext.newPage();
    await guest.goto(new URL(created.path, page.url()).href);
    await expect(guest.getByRole('alert')).toHaveText(
      'Приглашение не действует. Попросите новую ссылку у того, кто вас пригласил.',
    );
    await expect(guest.getByLabel('Пароль')).toHaveCount(0);
  } finally {
    await guestContext.close();
  }
});
