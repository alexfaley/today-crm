// Роли, этап 1: окно сотрудника выбирает роль и отдел, «Отключить» закрывает вход, «Включить» возвращает.
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

test('владелец меняет сотруднику роль, отключает и включает его', async ({ page, api }) => {
  const roles = await api.get('/api/roles');
  const manager = roles.find(r => r.builtin === 'manager');
  // исходная роль — «Руководитель отдела» (видимость отдела назначается с этапа 2)
  const head = roles.find(r => r.builtin === 'lead');
  const headName = head.name;
  const name = uniqueName('Сотрудник');
  const email = `roles-${Date.now().toString(36)}${process.pid}@example.test`;
  const password = 'roles-basic-password';
  const created = await api.post('/api/users', { name, email, password, role_id: head.id });

  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  const row = page.locator('.settings-users-row', { hasText: name });
  await expect(row).toContainText(headName);
  await row.getByRole('button', { name: name }).click();
  const panel = page.locator('.user-editor');
  await expect(panel.locator('.user-permission-button')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Роль', exact: true }).click();
  await page.getByRole('option', { name: 'Менеджер', exact: true }).click();
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel).toHaveCount(0);
  const saved = (await api.get('/api/users')).find(u => u.id === created.id);
  expect(saved.role_id).toBe(manager.id);
  await expect(row).toContainText('Менеджер');

  await row.getByRole('button', { name: name }).click();
  await panel.getByRole('button', { name: 'Отключить' }).click();
  await panel.getByRole('button', { name: 'Точно отключить?' }).click();
  await expect(panel).toHaveCount(0);
  await expect(row).toContainText('Отключён');
  const login = () => page.request.post('/api/login', { data: { email, password } });
  expect((await login()).status()).toBe(401);
  // вход тестового администратора мог слететь: проверка выше шла отдельной сессией запроса
  await page.request.post('/api/login', { data: { email: 'e2e@example.test', password: 'e2e-only-password' } });

  await row.getByRole('button', { name: name }).click();
  await panel.getByRole('button', { name: 'Включить' }).click();
  await expect(panel).toHaveCount(0);
  await expect(row).not.toContainText('Отключён');
  expect((await login()).status()).toBe(200);
});
