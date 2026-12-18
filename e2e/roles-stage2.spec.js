// Роли, этап 2: администратор назначает «Руководителя отдела» и роль на назначенных воронках в окне сотрудника.
// Руководитель видит сделки отдела и назначает ответственным только сотрудников отдела; сотрудник на воронках видит
// в меню «Сделки» только свои воронки, без «Входящих» (нет права раздела).
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';

const PASSWORD = 'roles-stage2-password';
let mailNo = 0;
const email = () => `stage2-${Date.now().toString(36)}${process.pid}${mailNo++}@example.test`;

// войти сотрудником в этом же окне: вход администратора из заготовки уходит
const loginAs = async (page, address) => {
  await page.context().clearCookies();
  const response = await page.request.post('/api/login', { data: { email: address, password: PASSWORD } });
  expect(response.ok(), 'вход ' + address).toBeTruthy();
};

const openUser = async (page, name) => {
  await page.goto('/settings');
  await openSettingsSection(page, 'Пользователи');
  const row = page.locator('.settings-users-row', { hasText: name });
  await row.getByRole('button', { name }).click();
  return page.locator('.user-editor');
};

test('«Руководитель отдела»: видит сделку коллеги, ответственным предлагает только отдел', async ({ page, api }) => {
  const roles = await api.get('/api/roles');
  const lead = roles.find(r => r.builtin === 'lead'),
    manager = roles.find(r => r.builtin === 'manager');
  const group = await api.post('/api/user-groups', { name: uniqueName('Отдел') });
  const other = await api.post('/api/user-groups', { name: uniqueName('Другой отдел') });
  const person = async (prefix, groupId) => {
    const address = email();
    const name = uniqueName(prefix);
    const user = await api.post('/api/users', {
      name,
      email: address,
      password: PASSWORD,
      role_id: manager.id,
      group_id: groupId,
    });
    return { ...user, name, email: address };
  };
  const head = await person('Глава', group.id),
    mate = await person('Коллега', group.id),
    stranger = await person('Чужой', other.id);
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Воронка отдела') });
  const [stage] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const mateDealName = uniqueName('Сделка коллеги'),
    strangerDealName = uniqueName('Сделка чужого');
  const mateDeal = await api.createDeal(mateDealName, stage.id, { owner_id: mate.id });
  await api.createDeal(strangerDealName, stage.id, { owner_id: stranger.id });

  const panel = await openUser(page, head.name);
  await panel.getByRole('button', { name: 'Роль', exact: true }).click();
  await page.getByRole('option', { name: lead.name }).click();
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel).toHaveCount(0);
  expect((await api.get('/api/users')).find(u => u.id === head.id).role_id).toBe(lead.id);

  await loginAs(page, head.email);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  await expect(page.getByText(mateDealName, { exact: true })).toBeVisible();
  await expect(page.getByText(strangerDealName, { exact: true })).toHaveCount(0);

  await page.goto(`/deals/${mateDeal.id}`);
  await page.getByTitle('Изменить: Ответственный').click();
  await expect(page.getByRole('listbox', { name: 'Ответственный' }).getByRole('option')).toHaveText([
    '—',
    head.name,
    mate.name,
  ]);
});

test('роль на назначенных воронках: поле «Воронки» в окне сотрудника, в меню — только назначенная', async ({
  page,
  api,
}) => {
  const role = await api.post('/api/roles', {
    name: uniqueName('На воронках'),
    kind: 'staff',
    rights: ['deals.create', 'deals.edit'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const mine = await api.post('/api/pipelines', { name: uniqueName('Своя воронка') });
  const foreign = await api.post('/api/pipelines', { name: uniqueName('Чужая воронка') });
  const name = uniqueName('Сотрудник воронки'),
    address = email();
  const user = await api.post('/api/users', { name, email: address, password: PASSWORD, role_id: role.id });

  const panel = await openUser(page, name);
  await panel.getByRole('button', { name: /^Воронки/ }).click();
  await page.getByRole('option', { name: mine.name }).click();
  await page.locator('.rep-scrim').click();
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel).toHaveCount(0);
  expect((await api.get('/api/users')).find(u => u.id === user.id).pipeline_ids).toEqual([mine.id]);

  await loginAs(page, address);
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await expect(page.locator('.pipeline-menu-row', { hasText: mine.name }).first()).toBeVisible();
  await expect(page.locator('.pipeline-menu-row', { hasText: foreign.name })).toHaveCount(0);
  // без права «Входящие» пункта в меню нет
  await expect(page.locator('.pipeline-menu-inbox')).toHaveCount(0);
});
