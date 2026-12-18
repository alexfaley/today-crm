// Роли: меню, настройки и окно гостя. Гость приходит по приглашению; в меню у него
// «Сделки», «Отчёты» (есть вкладка «Директору») и строка «Гостевой доступ до …», в «Настройках» — только личный
// блок. Администратор в окне гостя видит гостевые роли и «Доступ до» с нынешним сроком.
// Приглашения включаются настройкой TODAY_CRM_GUESTS=1; без неё тест пропускается (сервер e2e включит её).
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const PASSWORD = 'guest-menu-password';

test('гость: меню, настройки; администратор: окно гостя со сроком', async ({ page, api, browser }) => {
  test.skip(!(await api.get('/api/settings')).guests, 'приглашения выключены (TODAY_CRM_GUESTS)');
  const roles = await api.get('/api/roles');
  const base = roles.find(r => r.builtin === 'guest');
  const role = await api.post('/api/roles', {
    copy_of: base.id,
    name: uniqueName('Гость с отчётом'),
    rights: ['reports.ceo', 'see.notes'],
  });
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Воронка гостя') });
  const [stage] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  await api.createDeal(uniqueName('Сделка гостя'), stage.id);
  const invite = await api.post('/api/invites', {
    role_id: role.id,
    pipeline_ids: [pipeline.id],
    access: { days: 14 },
  });

  // гость принимает приглашение в своём окне и входит
  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  const name = uniqueName('Гость');
  const email = `guest-${Date.now().toString(36)}${process.pid}@example.test`;
  const accepted = await guestPage.request.post(`/api/invite/${invite.token}`, {
    data: { name, email, password: PASSWORD },
  });
  expect(accepted.status(), await accepted.text()).toBe(201);
  await guestPage.goto(`/deals?pipeline=${pipeline.id}`);
  const nav = guestPage.locator('.side nav');
  await expect(nav.getByRole('link', { name: 'Сделки' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Отчёты' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Настройки' })).toBeVisible();
  for (const hidden of ['Задачи', 'Поиск', 'База'])
    await expect(nav.getByRole('link', { name: hidden, exact: true })).toHaveCount(0);
  await expect(guestPage.locator('.side-guest-term')).toHaveText(/^Гостевой доступ до \d+ [а-я]+( \d{4})?$/);
  // на доске нет колонки «Входящие» и «Быстрого добавления»
  await expect(guestPage.locator('.inbox-column')).toHaveCount(0);
  await expect(guestPage.getByRole('button', { name: 'Быстрое добавление' })).toHaveCount(0);
  // над доской — без «Новой сделки» и меню «Ещё»: создавать, править и выгружать гостю нечего
  await expect(guestPage.getByRole('button', { name: 'НОВАЯ СДЕЛКА' })).toHaveCount(0);
  await expect(guestPage.getByRole('button', { name: 'Ещё', exact: true })).toHaveCount(0);
  if (process.env.GUEST_MENU_SHOT) await guestPage.screenshot({ path: process.env.GUEST_MENU_SHOT });
  // старая ссылка на «Задачи» ведёт на «Сделки»
  await guestPage.goto('/tasks');
  await expect(guestPage).toHaveURL(/\/deals/);
  // «Настройки» — личный блок и «Поддержать проект» (раздел обязателен для всех по лицензии, NOTICE 7(b))
  await guestPage.goto('/settings');
  const settingsNav = guestPage.locator('.settings-nav');
  await expect(settingsNav.getByRole('button')).toHaveText([
    'Общие настройки',
    'Поддержать проект',
    'Выйти из аккаунта',
  ]);
  await expect(guestPage.getByRole('heading', { name: 'Ваш профиль' })).toBeVisible();
  await expect(guestPage.getByRole('group', { name: 'Тема оформления' })).toBeVisible();
  await expect(guestPage.getByLabel('Мой язык')).toBeVisible();
  await expect(guestPage.getByRole('heading', { name: 'Пароль' })).toBeVisible();
  await expect(guestPage.locator('#account-name')).toHaveCount(0);
  // гость открывает «Поддержать проект»: строка авторства и ссылка на исходный код
  await settingsNav.getByRole('button', { name: 'Поддержать проект' }).click();
  await expect(guestPage.locator('.donate-author')).toContainText(
    'today CRM — разработка today agency, today-agency.ru',
  );
  await expect(guestPage.getByRole('link', { name: 'Исходный код' })).toHaveAttribute('href', /^https:\/\//);
  await guestContext.close();

  // администратор: окно гостя — гостевые роли, «Доступ до» с нынешним сроком
  const guest = (await api.get('/api/users')).find(u => u.email === email);
  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  await page.locator('.settings-users-row', { hasText: name }).getByRole('button', { name }).click();
  const panel = page.locator('.user-editor');
  await expect(panel.getByText(/^сейчас: до \d+ [а-я]+( \d{4})?$/)).toBeVisible();
  await panel.getByRole('button', { name: 'Роль', exact: true }).click();
  // в списке ролей — только гостевые: гостя не переводят в сотрудники
  await expect(page.getByRole('option').first()).toBeVisible();
  const offered = await page.getByRole('option').allInnerTexts();
  // список свежий: параллельные тесты на этом же сервере заводят свои гостевые роли
  const guestNames = (await api.get('/api/roles')).filter(r => r.kind === 'guest').map(r => r.name);
  expect(offered.map(text => text.trim())).toEqual(expect.arrayContaining([role.name]));
  for (const text of offered) expect(guestNames).toContain(text.trim());
  await page.getByRole('option', { name: role.name }).click();
  await panel.getByRole('group', { name: 'Доступ до' }).getByRole('button', { name: 'Бессрочно' }).click();
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel).toHaveCount(0);
  expect((await api.get('/api/users')).find(u => u.id === guest.id).access_until).toBeNull();
});
