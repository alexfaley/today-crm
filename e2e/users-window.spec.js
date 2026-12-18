// Роли, этап 3: список «Пользователи» фильтруется по роли; окно сотрудника показывает под ролью, что она даёт,
// отключает и включает вход и пишет это в «Историю».
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const PASSWORD = 'users-window-password';
let mailNo = 0;
const email = () => `users-window-${Date.now().toString(36)}${process.pid}${mailNo++}@example.test`;

test('администратор: фильтр по роли, смена роли с подписью, отключение и включение с историей', async ({
  page,
  api,
}) => {
  const roles = await api.get('/api/roles');
  const manager = roles.find(r => r.builtin === 'manager'),
    lead = roles.find(r => r.builtin === 'lead');
  const person = async (prefix, role) => {
    const name = uniqueName(prefix);
    const user = await api.post('/api/users', { name, email: email(), password: PASSWORD, role_id: role.id });
    return { ...user, name };
  };
  const seller = await person('Продавец', manager),
    chief = await person('Начальник', lead);

  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  const rows = page.locator('.settings-users-row');
  await expect(rows.filter({ hasText: chief.name })).toHaveCount(1);

  // фильтр «Менеджер»: в списке только менеджеры
  await page.getByRole('button', { name: 'Фильтр по роли' }).click();
  await page.getByRole('option', { name: manager.name, exact: true }).click();
  await expect(rows.filter({ hasText: seller.name })).toHaveCount(1);
  await expect(rows.filter({ hasText: chief.name })).toHaveCount(0);
  const roleCells = await rows.locator('span:last-child').allTextContents();
  expect(roleCells.length).toBeGreaterThan(0);
  for (const cell of roleCells) expect(cell.split(' · ')[0]).toBe(manager.name);

  // роль «Руководитель отдела»: под выбором — что она даёт
  const row = rows.filter({ hasText: seller.name });
  await row.getByRole('button', { name: seller.name }).click();
  const panel = page.locator('.user-editor');
  await panel.getByRole('button', { name: 'Роль', exact: true }).click();
  await page.getByRole('option', { name: lead.name, exact: true }).click();
  await expect(panel.locator('.user-editor-role-summary')).toContainText('сделки отдела');
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel).toHaveCount(0);
  expect((await api.get('/api/users')).find(u => u.id === seller.id).role_id).toBe(lead.id);

  // сотрудник теперь не менеджер: возвращаем «Все роли»
  await page.getByRole('button', { name: 'Фильтр по роли' }).click();
  await page.getByRole('option', { name: 'Все роли', exact: true }).click();
  const sellerRow = rows.filter({ hasText: seller.name });
  await expect(sellerRow).toContainText(lead.name);

  // «Отключить» → «Точно отключить?» → «Отключён», в «Истории» первой строкой «вход отключён»
  await sellerRow.getByRole('button', { name: seller.name }).click();
  await expect(
    panel.getByText('Вход и сессии закрываются сразу, сделки и история остаются. Включить можно обратно.'),
  ).toBeVisible();
  await panel.getByRole('button', { name: 'Отключить' }).click();
  await panel.getByRole('button', { name: 'Точно отключить?' }).click();
  await expect(panel).toHaveCount(0);
  await expect(sellerRow).toContainText('Отключён');
  // отключённые — внизу списка
  await expect(rows.last()).toContainText('Отключён');

  await sellerRow.getByRole('button', { name: seller.name }).click();
  const history = panel.getByRole('list', { name: 'История' });
  await expect(history.getByRole('listitem').first()).toContainText('вход отключён');
  await expect(history).toContainText(`роль «${manager.name}» → «${lead.name}»`);
  await panel.getByRole('button', { name: 'Включить' }).click();
  await expect(panel).toHaveCount(0);
  await expect(sellerRow).not.toContainText('Отключён');
});
