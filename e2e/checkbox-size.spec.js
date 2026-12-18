// Флажок .check везде 18 x 18: правило вне слоя ui (width, height, flex у input в стилях экрана) перебивает слой ui
// и схлопывает флажок с appearance: none. Проверяем живые экраны, где флажки есть.
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

const sizes = page =>
  page.evaluate(() =>
    [...document.querySelectorAll('input.check')]
      .filter(el => el.offsetParent !== null)
      .map(el => {
        const r = el.getBoundingClientRect();
        return `${el.closest('[class]')?.className || '?'} ${Math.round(r.width)}x${Math.round(r.height)}`;
      }),
  );
const expect18 = async (page, where, min = 1) => {
  const found = await sizes(page);
  expect(found.length, `${where}: флажков на экране`).toBeGreaterThanOrEqual(min);
  expect(
    found.filter(s => !s.endsWith(' 18x18')),
    `${where}: флажок не 18x18`,
  ).toEqual([]);
};

test('флажки 18x18: список задач, список сделок, роли, интеграции, поля', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Размер флажка'), stage.id);
  await api.post('/api/tasks', {
    title: uniqueName('Задача'),
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
  });

  await page.goto('/tasks');
  await expect(page.locator('.tc-task-row input.check').first()).toBeVisible();
  await expect18(page, 'список задач');

  await page.goto('/deals/all');
  await expect(page.locator('.deal-list-row input.check').first()).toBeVisible();
  await expect18(page, 'список сделок');

  await page.goto('/settings');
  await openSettingsSection(page, 'Роли');
  await expect(page.locator('.roles-actions input.check').first()).toBeVisible();
  await expect18(page, 'роли');

  await openSettingsSection(page, 'Интеграции');
  await expect(page.locator('.integrations-form input.check').first()).toBeVisible();
  await expect18(page, 'интеграции');

  await openSettingsSection(page, 'Поля');
  await page.getByRole('button', { name: 'Добавить поле' }).first().click();
  await expect(page.locator('.field-add-api input.check')).toBeVisible();
  await expect18(page, 'окно «Новое поле»');
});

test('флажки 18x18: карточка сделки, форма нового контакта, «+ поле»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const company = await api.post('/api/companies', { name: uniqueName('Размер') });
  const deal = await api.createDeal(uniqueName('Размер флажка'), stage.id, { company_id: company.id });
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  await form.getByRole('textbox', { name: 'Компания нового контакта' }).fill(uniqueName('Другая'));
  await expect(form.locator('input.check')).toBeVisible();
  await expect18(page, 'новый контакт: «из другой компании»');
  await form.getByRole('button', { name: '+ поле контакта' }).click();
  await expect(form.locator('input.check')).toHaveCount(2);
  await expect18(page, 'новый контакт: «+ поле» («только по API»)', 2);
});

// окно задачи календаря: правило полей окна (.task-result-dialog input { flex: 1 }) вне слоя растягивало флажки пунктов
test('флажки 18x18: пункты чек-листа в окне задачи календаря; задача без текста — без «—»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Календарь флажки'), stage.id);
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const title = uniqueName('Календарь пункты');
  await api.post('/api/tasks', { title, deal_id: deal.id, due_at: noon.toISOString(), checklist: ['Раз', 'Два'] });
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await page.getByLabel('Поиск и фильтр').fill(title);
  await page.locator('.tc-calendar-event', { hasText: title }).first().click();
  const dialog = page.getByRole('dialog', { name: /Завершить задачу|Результат задачи/ });
  await expect(dialog.locator('.task-checklist-row input.check')).toHaveCount(2);
  await expect18(page, 'окно задачи календаря: пункты', 2);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // задача без текста: в шапке окна тип без висячего «—»
  const bareName = uniqueName('Календарь без текста');
  const bare = await api.createDeal(bareName, stage.id);
  await api.post('/api/tasks', { title: '', task_type: 'пинг', deal_id: bare.id, due_at: noon.toISOString() });
  await page.getByLabel('Поиск и фильтр').fill(bareName);
  await page.locator('.tc-calendar-event', { hasText: bareName }).first().click();
  await expect(dialog.locator('.task-result-summary')).toBeVisible();
  await expect(dialog.locator('.task-result-summary')).not.toContainText('—');
});
