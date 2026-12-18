// Языки: свой язык сотрудника в «Настройки → Общие» — интерфейс переключается;
// тип задачи из английского интерфейса сохраняется в базе по-русски (данные не переводятся).
import { test, expect, uniqueName } from './fixtures.js';

test('свой язык: English и Srpski, тип задачи в базе по-русски', async ({ page, api }) => {
  // свой сотрудник: язык общего тестового пользователя менять нельзя — соседние тесты ждут русский
  const email = `${uniqueName('lang').replace(/\s+/g, '-')}@example.test`.toLowerCase();
  await api.post('/api/users', {
    name: 'Lang Tester',
    email,
    password: 'lang-tester-password',
    role_id: (await api.get('/api/roles')).find(r => r.kind === 'owner').id,
  });
  await page.request.post('/api/login', { data: { email, password: 'lang-tester-password' } });
  await page.goto('/settings');
  const mine = page.getByRole('button', { name: /^Мой язык/ });
  await mine.click();
  await page.getByRole('option', { name: 'English' }).click();
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Deals' })).toBeVisible();
  // задача из английского интерфейса
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Lang'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  await page.getByRole('button', { name: 'Add task' }).first().click();
  // вкладки записи переводятся при загрузке модуля (DealComposer.jsx): словарь пришёл раньше (src/boot.js)
  await expect(page.getByRole('tab', { name: 'Note', exact: true })).toBeVisible();
  await page.locator('[contenteditable="true"]').last().click();
  await page.keyboard.type('Call back');
  await page.getByRole('button', { name: 'Set', exact: true }).click();
  await expect.poll(async () => (await api.get(`/api/deals/${deal.id}`)).tasks?.[0]?.task_type).toBe('Связаться');
  // сербский и обратно «как у CRM»; открытая CRM сама перезагрузится на новый язык — уходим с неё, чтобы не гоняться
  await page.goto('about:blank');
  await page.request.put('/api/me/lang', { data: { lang: 'sr' } });
  await page.goto('/settings');
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Poslovi' })).toBeVisible();
  await page.goto('about:blank');
  await page.request.put('/api/me/lang', { data: { lang: '' } });
  await page.goto('/settings');
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Сделки' })).toBeVisible();
});
