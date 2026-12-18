// Роли: экран «Роли» в «Настройках». Администратор заводит роль, копирует
// готовую, удаляет роль с переводом сотрудника; несохранённые правки не теряются при щелчке по другой роли; гостевая
// роль без таблицы «Действия». Кадровик видит более широкую роль только для чтения; без права «Роли» раздела нет.
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const PASSWORD = 'roles-screen-password';
let mailNo = 0;
const email = () => `roles-screen-${Date.now().toString(36)}${process.pid}${mailNo++}@example.test`;

const openRoles = async page => {
  await page.goto('/settings');
  await openSettingsSection(page, 'Роли');
  await expect(page.locator('.roles-item').first()).toBeVisible();
};
// пункт списка ролей с точным названием
const roleItem = (page, name) => page.locator('.roles-item').filter({ has: page.getByText(name, { exact: true }) });
const pickRole = async (page, name) => {
  await roleItem(page, name).getByRole('button').click();
  await expect(page.getByLabel('Название роли')).toHaveValue(name);
};
const editor = page => page.getByRole('region', { name: 'Правка роли' });

const loginAs = async (page, address) => {
  await page.context().clearCookies();
  const response = await page.request.post('/api/login', { data: { email: address, password: PASSWORD } });
  expect(response.ok(), 'вход ' + address).toBeTruthy();
};

test('новая роль: «Только свои», «Сделки: создавать», «Мой день» — в списке с подписью, права ровно эти', async ({
  page,
  api,
}, testInfo) => {
  const name = uniqueName('Стажёр');
  await openRoles(page);
  await page.getByRole('button', { name: '+ Новая роль' }).click();
  await page.getByLabel('Название роли').fill(name);
  await page.getByRole('button', { name: 'Только свои', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Сделки: создавать' }).check();
  await page.getByRole('button', { name: 'Мой день', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Мой день', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor(page).getByRole('button', { name: 'Сохранить' }).click();
  await expect(roleItem(page, name)).toContainText('0 · свои сделки, без удаления');
  await expect(roleItem(page, name)).toHaveClass(/active/);
  const saved = (await api.get('/api/roles')).find(r => r.name === name);
  expect(saved.rights).toEqual(['deals.create', 'reports.day']);
  expect(saved.deal_scope).toBe('own');
  // история роли: строка о создании
  await expect(editor(page).getByText(`Роль «${name}» создана`, { exact: false })).toBeVisible();

  // снимок экрана для сверки с макетом: путь задаёт тот, кто запускает
  if (process.env.ROLES_SCREENSHOT && testInfo.project.name === 'chromium') {
    await pickRole(page, 'Менеджер');
    await page.screenshot({ path: process.env.ROLES_SCREENSHOT });
    // узкий экран: список ролей над правкой
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: process.env.ROLES_SCREENSHOT.replace(/\.png$/, '-narrow.png') });
  }
});

test('копия «Менеджер»: выбрана, права те же; у встроенной нет «Удалить», роль администратора — только чтение', async ({
  page,
  api,
}) => {
  await openRoles(page);
  await pickRole(page, 'Менеджер');
  await expect(editor(page).getByRole('button', { name: 'Удалить' })).toHaveCount(0);
  await editor(page).getByRole('button', { name: 'Копировать' }).click();
  await expect(page.getByLabel('Название роли')).toHaveValue('Менеджер (копия)');
  await expect(roleItem(page, 'Менеджер (копия)')).toHaveClass(/active/);
  const roles = await api.get('/api/roles');
  const manager = roles.find(r => r.builtin === 'manager'),
    copy = roles.find(r => r.name === 'Менеджер (копия)');
  expect(copy.rights).toEqual(manager.rights);
  expect(copy.deal_scope).toBe(manager.deal_scope);
  // копию удалить можно
  await expect(editor(page).getByRole('button', { name: 'Удалить' })).toBeVisible();

  await pickRole(page, 'Администратор');
  await expect(roleItem(page, 'Администратор')).toContainText('основная');
  const remove = page.getByRole('checkbox', { name: 'Сделки: удалять' });
  await expect(remove).toBeChecked();
  await expect(remove).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Мой день', exact: true })).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  await expect(editor(page).getByRole('button', { name: 'Удалить' })).toHaveCount(0);
  await expect(editor(page).getByRole('button', { name: 'Копировать' })).toBeEnabled();
});

test('удаление роли с сотрудником: окно перевода, сотрудник переходит на «Менеджер»', async ({ page, api }) => {
  const roles = await api.get('/api/roles');
  const manager = roles.find(r => r.builtin === 'manager');
  const name = uniqueName('Стажёр');
  const role = await api.post('/api/roles', {
    name,
    kind: 'staff',
    rights: ['deals.create'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  const user = await api.post('/api/users', {
    name: uniqueName('Стажёр Петров'),
    email: email(),
    password: PASSWORD,
    role_id: role.id,
  });
  await openRoles(page);
  await expect(roleItem(page, name)).toContainText('1 · свои сделки, без удаления');
  await pickRole(page, name);
  await editor(page).getByRole('button', { name: 'Удалить' }).click();
  const dialog = page.getByRole('dialog', { name: `Удалить роль «${name}»` });
  await expect(dialog).toContainText('Перевести 1 сотрудника на роль:');
  await dialog.getByRole('button', { name: 'Новая роль сотрудников' }).click();
  // гостевую роль назначить пока нельзя — её в выборе нет
  await expect(page.getByRole('option', { name: 'Гость', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Менеджер', exact: true }).click();
  await dialog.getByRole('button', { name: 'Удалить и перевести' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(roleItem(page, name)).toHaveCount(0);
  expect((await api.get('/api/users')).find(u => u.id === user.id).role_id).toBe(manager.id);
  expect((await api.get('/api/roles')).some(r => r.id === role.id)).toBe(false);
});

test('несохранённые правки: щелчок по другой роли не переключает, «Отменить правки» — переключает', async ({
  page,
  api,
}) => {
  const name = uniqueName('Стажёр');
  const role = await api.post('/api/roles', {
    name,
    kind: 'staff',
    rights: ['deals.create'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  await openRoles(page);
  await pickRole(page, name);
  await page.getByRole('button', { name: 'Мой день', exact: true }).click();
  await roleItem(page, 'Менеджер').getByRole('button').click();
  await expect(editor(page).getByText('Правки не сохранены')).toBeVisible();
  await expect(page.getByLabel('Название роли')).toHaveValue(name);
  await editor(page).getByRole('button', { name: 'Отменить правки' }).click();
  await expect(page.getByLabel('Название роли')).toHaveValue('Менеджер');
  await expect(roleItem(page, 'Менеджер')).toHaveClass(/active/);
  await expect(editor(page).getByText('Правки не сохранены')).toHaveCount(0);
  // правка не ушла на сервер
  expect((await api.get('/api/roles')).find(r => r.id === role.id).rights).toEqual(['deals.create']);
});

test('несохранённые правки: щелчок по своей же карточке ничего не меняет, «Сохранить» записывает правку', async ({
  page,
  api,
}) => {
  const name = uniqueName('Стажёр');
  const role = await api.post('/api/roles', {
    name,
    kind: 'staff',
    rights: ['deals.create'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  await openRoles(page);
  await pickRole(page, name);
  const day = page.getByRole('button', { name: 'Мой день', exact: true });
  await day.click();
  await roleItem(page, name).getByRole('button').click();
  await expect(editor(page).getByText('Правки не сохранены')).toHaveCount(0);
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await editor(page).getByRole('button', { name: 'Сохранить' }).click();
  // после записи правка на экране та же и уже не «несохранённая»
  await expect(editor(page).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  expect((await api.get('/api/roles')).find(r => r.id === role.id).rights).toEqual(['deals.create', 'reports.day']);
});

test('несохранённые правки: щелчок по другой роли, «Сохранить» — правка записана, другая роль открыта свежей', async ({
  page,
  api,
}) => {
  const body = { kind: 'staff', rights: ['deals.create'], deal_scope: 'own', pipeline_scope: 'all' };
  const first = await api.post('/api/roles', { ...body, name: uniqueName('Стажёр') });
  const second = await api.post('/api/roles', { ...body, name: uniqueName('Практикант') });
  await openRoles(page);
  // вторую роль меняют, пока экран открыт: после «Сохранить» она должна открыться с этой правкой
  await api.patch(`/api/roles/${second.id}`, { rights: ['deals.create', 'reports.ceo'] });
  await pickRole(page, first.name);
  await page.getByRole('button', { name: 'Мой день', exact: true }).click();
  await roleItem(page, second.name).getByRole('button').click();
  await expect(editor(page).getByText('Правки не сохранены')).toBeVisible();
  await editor(page).getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByLabel('Название роли')).toHaveValue(second.name);
  await expect(editor(page).getByText('Правки не сохранены')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Директору', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor(page).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  const roles = await api.get('/api/roles');
  expect(roles.find(r => r.id === first.id).rights).toEqual(['deals.create', 'reports.day']);
  // сохранённая роль при возврате — с новыми правами и без несохранённых правок
  await pickRole(page, first.name);
  await expect(page.getByRole('button', { name: 'Мой день', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor(page).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
});

test('копия «Гость» — гостевая: без таблицы «Действия» и «Видит сделки», только права «можно гостю»', async ({
  page,
}) => {
  await openRoles(page);
  await pickRole(page, 'Гость');
  await editor(page).getByRole('button', { name: 'Копировать' }).click();
  await expect(page.getByLabel('Название роли')).toHaveValue('Гость (копия)');
  await expect(roleItem(page, 'Гость (копия)')).toContainText('гость');
  await expect(roleItem(page, 'Гость (копия)')).toContainText('назначенные воронки, только чтение');
  await expect(editor(page).getByRole('heading', { name: 'Действия' })).toHaveCount(0);
  await expect(editor(page).getByText('Видит сделки')).toHaveCount(0);
  await expect(editor(page).getByText('Только назначенные')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Директору', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Мой день', exact: true })).toHaveCount(0);
  // права без «можно гостю» не показываются: «Роли» из «Настроек CRM»
  await expect(editor(page).locator('.roles-chips').getByRole('button', { name: 'Роли', exact: true })).toHaveCount(0);
});

test('кадровик с правом «Роли»: роль шире своей — только для чтения, ручной PATCH — 403', async ({ page, api }) => {
  const hrRole = await api.post('/api/roles', {
    name: uniqueName('Кадровик'),
    kind: 'staff',
    rights: ['deals.create', 'settings.roles'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  const address = email();
  await api.post('/api/users', {
    name: uniqueName('Кадровик'),
    email: address,
    password: PASSWORD,
    role_id: hrRole.id,
  });
  const lead = (await api.get('/api/roles')).find(r => r.builtin === 'lead');
  await loginAs(page, address);
  await openRoles(page);
  await pickRole(page, lead.name);
  await expect(page.getByRole('checkbox', { name: 'Сделки: удалять' })).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  await expect(editor(page).getByRole('button', { name: 'Копировать' })).toBeVisible();
  const response = await page.request.patch(`/api/roles/${lead.id}`, { data: { rights: ['deals.create'] } });
  expect(response.status()).toBe(403);
});

test('сотрудник без права «Роли»: раздела «Роли» в «Настройках» нет', async ({ page, api }) => {
  const manager = (await api.get('/api/roles')).find(r => r.builtin === 'manager');
  const address = email();
  await api.post('/api/users', {
    name: uniqueName('Менеджер'),
    email: address,
    password: PASSWORD,
    role_id: manager.id,
  });
  await loginAs(page, address);
  await page.goto('/settings');
  // папка «Команда» без «Ролей»: у менеджера нет права settings.roles
  await page.locator('.settings-folder', { hasText: 'Команда' }).click();
  await expect(page.locator('.settings-nav').getByRole('button', { name: 'Пользователи' })).toBeVisible();
  await expect(page.locator('.settings-nav').getByRole('button', { name: 'Роли', exact: true })).toHaveCount(0);
});
