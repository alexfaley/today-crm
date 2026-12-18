// Роли: карточка сделки и доска у гостя только для чтения. Гость видит значения,
// но без поля постановки задачи, формы под лентой, выбора этапа, меню «···» и правки полей; карточку на доске не
// перетащить; задача раскрывается блоком под строкой (TaskInlineBlock) с пунктами чек-листа, но без «Выполнить»,
// переноса, значков правки и без отметки пунктов. Приглашения включаются настройкой TODAY_CRM_GUESTS=1; без неё тест пропускается.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('гость: карточка сделки без правки, карточку на доске не перетащить', async ({ api, browser }) => {
  test.skip(!(await api.get('/api/settings')).guests, 'приглашения выключены (TODAY_CRM_GUESTS)');
  const base = (await api.get('/api/roles')).find(r => r.builtin === 'guest');
  const role = await api.post('/api/roles', {
    copy_of: base.id,
    name: uniqueName('Гость сделки'),
    rights: ['see.notes'],
  });
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Воронка гостя') });
  const [first, second] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const name = uniqueName('Сделка гостя');
  const deal = await api.createDeal(name, first.id, { description: 'Описание для гостя', source: 'Сайт' });
  await api.post(`/api/deals/${deal.id}/notes`, { body: 'Примечание для гостя' });
  await api.post('/api/tasks', {
    title: 'Задача для гостя',
    deal_id: deal.id,
    due_at: new Date(Date.now() + 864e5).toISOString(),
    checklist: ['Пункт для гостя'],
  });
  const invite = await api.post('/api/invites', {
    role_id: role.id,
    pipeline_ids: [pipeline.id],
    access: { days: 14 },
  });

  const context = await browser.newContext({ viewport: WIDE });
  const page = await context.newPage();
  const accepted = await page.request.post(`/api/invite/${invite.token}`, {
    data: {
      name: uniqueName('Гость'),
      email: `guest-deal-${Date.now().toString(36)}${process.pid}@example.test`,
      password: 'guest-deal-password',
    },
  });
  expect(accepted.status(), await accepted.text()).toBe(201);

  // доска: карточка не поднимается, этап не меняется
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const card = page.locator('.deal-card', { hasText: name });
  await expect(card).toBeVisible();
  const from = await card.boundingBox();
  const to = await page.locator(`[data-stage-id="${second.id}"]`).boundingBox();
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, to.y + 120, { steps: 10 });
  await expect(page.locator('body.board-dragging')).toHaveCount(0);
  await page.mouse.up();
  expect((await api.deal(deal.id)).stage_id).toBe(first.id);
  await expect(page.locator(`[data-stage-id="${first.id}"]`).getByText(name)).toBeVisible();
  await expect(page.getByText('Перетащите сделку сюда')).toHaveCount(0);

  // карточка: значения видны, кнопок правки нет
  await card.click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByText('Описание для гостя')).toBeVisible();
  await expect(page.getByText('Примечание для гостя')).toBeVisible();
  await expect(page.getByText('Задача для гостя')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Поставить задачу' })).toHaveCount(0);
  await expect(page.locator('.note-compose')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Действия со сделкой' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Выбрать воронку' })).toHaveCount(0);
  await expect(page.locator('.deal-stage-picker > button').first()).toBeDisabled();
  await expect(page.locator('.deal-stage-picker > button:not(.deal-pipeline-button)')).toBeDisabled();
  await expect(page.locator('.deal-inline-text:is(button)')).toHaveCount(0);
  await expect(page.locator('.deal-inline-text.is-readonly').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Выполнить' })).toHaveCount(0);
  await expect(page.locator('.deal-note-pin')).toHaveCount(0);
  await expect(page.locator('.deal-contacts-head button')).toHaveCount(0);
  // блок задачи: пункты видны, счётчик «0/1», правки нет
  const row = page.locator('.open-task', { hasText: 'Задача для гостя' });
  await expect(row.locator('.task-badge')).toBeVisible();
  await row.locator('.open-task-text').click();
  const block = row.locator('.task-inline');
  await expect(block).toBeVisible();
  await expect(block.getByText('Пункт для гостя')).toBeVisible();
  await expect(block.locator('input[type=checkbox]')).toBeDisabled();
  await expect(block.locator('.task-inline-result')).toHaveCount(0);
  await expect(block.locator('.task-inline-foot')).toHaveCount(0);
  for (const name of ['Выполнить', 'Чек-лист', 'Важная задача', 'Изменить задачу', 'Удалить задачу', 'Завтра'])
    await expect(block.getByRole('button', { name })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(block).toHaveCount(0);
  await page.locator('.detail-tabs button', { hasText: 'Файлы' }).click();
  await expect(page.getByRole('button', { name: 'ПРИКРЕПИТЬ ФАЙЛ' })).toHaveCount(0);
  await page.locator('.detail-tabs button', { hasText: 'Задачи' }).click();
  await expect(page.getByRole('button', { name: 'Поставить задачу' })).toHaveCount(0);
  await page.locator('.detail-tabs button', { hasText: 'Сделка' }).click();
  if (process.env.GUEST_DEAL_SHOT) await page.screenshot({ path: process.env.GUEST_DEAL_SHOT });
  await context.close();
});
