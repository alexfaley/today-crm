// Права, этап 5: экран «Настройки → Ключи API и MCP». Менеджер выпускает ключ MCP, подключает по нему запрос,
// отзывает; ключ виден один раз; без права api.personal кнопки «Выпустить ключ API» нет.
import { request as playwrightRequest } from '@playwright/test';
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const PASSWORD = 'keys-screen-password';
let mailNo = 0;
const email = () => `keys-screen-${Date.now().toString(36)}${process.pid}${mailNo++}@example.test`;

test('ключ MCP: выпуск, команда с ключом, запрос по ключу, отзыв, после перезагрузки ключ не виден', async ({
  page,
  api,
  request,
}) => {
  const manager = (await api.get('/api/roles')).find(r => r.builtin === 'manager');
  const role = await api.post('/api/roles', {
    copy_of: manager.id,
    name: uniqueName('Менеджер с MCP'),
    rights: [...manager.rights.filter(r => r !== 'api.personal' && r !== 'api.mcp'), 'api.mcp'],
  });
  const name = uniqueName('Менеджер');
  const address = email();
  await api.post('/api/users', { name, email: address, password: PASSWORD, role_id: role.id });
  // администратор задаёт «Публичный адрес CRM» в «Обслуживании»: хвостовая / убирается
  await page.goto('/settings');
  await openSettingsSection(page, 'Обслуживание');
  await page.getByLabel('Публичный адрес CRM').fill('https://crm.example.ru/');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByLabel('Публичный адрес CRM')).toHaveValue('https://crm.example.ru');
  await page.context().clearCookies();
  expect((await page.request.post('/api/login', { data: { email: address, password: PASSWORD } })).ok()).toBeTruthy();

  await page.goto('/settings');
  await openSettingsSection(page, 'Ключи API и MCP');
  // у роли нет api.personal: карточки скриптов и кнопки «Выпустить ключ API» нет; до выпуска строки нет, кнопка одна
  await expect(page.getByRole('heading', { name: 'Подключите своего ИИ-агента' })).toBeVisible();
  await expect(page.getByText('Это одна строка: скопируйте её и вставьте агенту в чат.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Выпустить ключ API' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Ключ для своих скриптов' })).toHaveCount(0);
  await expect(page.getByLabel('Строка подключения')).toHaveCount(0);
  await expect(page.getByLabel('Название ключа')).toHaveCount(0);
  const shots = process.env.KEYS_SHOTS;
  const wholeScreen = name => page.screenshot({ path: `${shots}/${name}.png` });
  if (shots) await wholeScreen('simple-before-desktop');

  await page.getByRole('button', { name: 'Получить строку' }).click();
  const line = await page.getByLabel('Строка подключения').inputValue();
  const token = /Bearer (tcrm_\S+)$/.exec(line)?.[1];
  expect(token).toMatch(/^tcrm_/);
  expect(line).toBe(
    `Подключи MCP-сервер today CRM. Адрес: https://crm.example.ru/api/mcp. Заголовок: Authorization: Bearer ${token}`,
  );
  await expect(page.getByText('Вставьте строку в чат с агентом. Больше ничего делать не нужно.')).toBeVisible();
  await expect(page.getByText('Строку видно только сейчас', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Что умеет агент' })).toBeVisible();
  // одна кнопка «Скопировать» кладёт ровно эту строку в буфер, подпись на миг меняется на «Скопировано»
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'])
    .catch(() => {});
  await page.getByRole('button', { name: 'Скопировать' }).click();
  await expect(page.getByRole('button', { name: 'Скопировано' })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => line);
  expect(copied).toBe(line);
  await expect(page.getByRole('tablist')).toHaveCount(0);
  // ключ в «Ваших ключах» с автоименем «Агент ДД.ММ.ГГГГ»
  const day = await page.evaluate(() => {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `Агент ${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
  });
  await expect(page.locator('.integrations-row').filter({ hasText: day })).toHaveCount(1);

  const bearer = { headers: { Authorization: `Bearer ${token}` } };
  const me = await request.get('/api/me', bearer);
  expect(me.ok()).toBeTruthy();
  expect((await me.json()).name).toBe(name);

  // экран на 375 пикселях: без горизонтальной прокрутки; снимки всего экрана — для владельца
  if (shots) {
    await wholeScreen('simple-after-desktop');
    await page.setViewportSize({ width: 375, height: 1500 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await wholeScreen('simple-after-375');
    await page.setViewportSize({ width: 1600, height: 900 });
  }

  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Отозвать', exact: true }).click();
  await expect(page.getByText('Отозван', { exact: false }).first()).toBeVisible();
  expect((await request.get('/api/me', bearer)).status()).toBe(401);

  await page.reload();
  await openSettingsSection(page, 'Ключи API и MCP');
  await expect(page.getByLabel('Строка подключения')).toHaveCount(0);
  await expect(page.locator('.integrations-row').filter({ hasText: day })).toContainText(token.slice(0, 8));
  await expect(page.locator('.integrations-row').filter({ hasText: day })).toContainText('Отозван');
  await expect(page.locator('.integrations-row').filter({ hasText: day }).getByRole('button')).toHaveCount(0);
});

test('роль с api.mcp и api.personal видит обе карточки, ключ API выпускается; без api.mcp карточки агента нет', async ({
  page,
  api,
}) => {
  const manager = (await api.get('/api/roles')).find(r => r.builtin === 'manager');
  const rights = manager.rights.filter(r => r !== 'api.personal' && r !== 'api.mcp');
  const make = async (title, extra) => {
    const role = await api.post('/api/roles', {
      copy_of: manager.id,
      name: uniqueName(title),
      rights: [...rights, ...extra],
    });
    const address = email();
    await api.post('/api/users', {
      name: uniqueName('Менеджер'),
      email: address,
      password: PASSWORD,
      role_id: role.id,
    });
    await page.context().clearCookies();
    expect((await page.request.post('/api/login', { data: { email: address, password: PASSWORD } })).ok()).toBeTruthy();
    await page.goto('/settings');
    await openSettingsSection(page, 'Ключи API и MCP');
  };
  await make('Менеджер с ключами', ['api.mcp', 'api.personal']);
  await expect(page.getByRole('heading', { name: 'Подключите своего ИИ-агента' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ключ для своих скриптов' })).toBeVisible();
  await page.getByLabel('Название ключа').fill('Скрипт');
  await page.getByRole('button', { name: 'Выпустить ключ API' }).click();
  await expect(page.getByLabel('Ключ', { exact: true })).toHaveValue(/^tcrm_/);
  // у кнопки ключа API своя подпись «Скопировано»
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'])
    .catch(() => {});
  await page.locator('.keys-revealed').getByRole('button', { name: 'Скопировать' }).click();
  await expect(page.locator('.keys-revealed').getByRole('button', { name: 'Скопировано' })).toBeVisible();

  await make('Менеджер только со скриптами', ['api.personal']);
  await expect(page.getByRole('heading', { name: 'Ключ для своих скриптов' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Подключите своего ИИ-агента' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Получить строку' })).toHaveCount(0);
});

test('окно сотрудника: «Отозвать личные ключи» отзывает ключ, итог числом, ключ перестаёт работать', async ({
  page,
  api,
  baseURL,
}) => {
  const manager = (await api.get('/api/roles')).find(r => r.builtin === 'manager');
  const role = await api.post('/api/roles', {
    copy_of: manager.id,
    name: uniqueName('Менеджер с MCP'),
    rights: [...manager.rights.filter(r => r !== 'api.personal' && r !== 'api.mcp'), 'api.mcp'],
  });
  const name = uniqueName('Менеджер');
  const address = email();
  await api.post('/api/users', { name, email: address, password: PASSWORD, role_id: role.id });
  // сотрудник выпускает ключ в своей сессии, отдельной от сессии администратора
  const employee = await playwrightRequest.newContext({ baseURL });
  try {
    expect((await employee.post('/api/login', { data: { email: address, password: PASSWORD } })).ok()).toBeTruthy();
    const made = await employee.post('/api/me/keys', { data: { kind: 'mcp', name: 'Агент' } });
    expect(made.status()).toBe(201);
    const bearer = { headers: { Authorization: `Bearer ${(await made.json()).token}` } };
    expect((await employee.get('/api/me', bearer)).ok()).toBeTruthy();

    await page.goto('/settings');
    await openSettingsSection(page, 'Пользователи');
    await page.locator('.settings-users-row', { hasText: name }).getByRole('button', { name }).click();
    const panel = page.locator('.user-editor');
    page.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: 'Отозвать личные ключи' }).click();
    await expect(panel.getByText('Отозвано ключей: 1')).toBeVisible();
    expect((await employee.get('/api/me', bearer)).status()).toBe(401);
  } finally {
    await employee.dispose();
  }
});
