// Вкладка «Задачи» в карточке сделки вместо «Статистики»: счётчики, группы, блок задачи, «в ленте»
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

const day = offset => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  d.setHours(12, 0, 0, 0);
  return d.toISOString();
};

test('вкладка «Задачи»: счётчики, группы, выполненные, блок задачи и «в ленте»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Вкладка задач'), first.id);
  await api.post('/api/tasks', { title: 'Просроченная', deal_id: deal.id, due_at: day(-3) });
  await api.post('/api/tasks', { title: 'Предстоящая', deal_id: deal.id, due_at: day(3) });
  const done = await api.post('/api/tasks', { title: 'Сделанная', deal_id: deal.id, due_at: day(-1) });
  await api.patch(`/api/tasks/${done.id}`, { completed: true, result: 'созвонились' });
  await page.goto(`/deals/${deal.id}`);

  const tab = page.locator('.detail-tabs button', { hasText: 'Задачи' });
  await expect(tab.locator('.tab-count:not(.is-overdue)')).toHaveText('1');
  await expect(tab.locator('.tab-count.is-overdue')).toHaveText('1');
  await tab.click();

  const panel = page.locator('.deal-tasks-tab');
  await expect(panel.getByRole('region', { name: 'Просрочено' })).toContainText('Просроченная');
  await expect(panel.getByRole('region', { name: 'Предстоящие' })).toContainText('Предстоящая');
  await expect(panel).not.toContainText('Сделанная');
  await panel.getByRole('button', { name: /Выполненные · 1/ }).click();
  await expect(panel).toContainText('Сделанная');
  await expect(panel).toContainText('Сделка создана');

  // «в ленте» — карточка просроченной задачи в ленте на экране
  await panel.getByRole('region', { name: 'Просрочено' }).getByRole('button', { name: 'в ленте' }).click();
  await expect(page.locator('.urgent-task', { hasText: 'Просроченная' })).toBeInViewport();

  // щелчок по тексту — блок задачи под строкой
  const upcoming = panel.locator('.open-task', { hasText: 'Предстоящая' });
  await upcoming.locator('.open-task-text').click();
  await expect(upcoming.locator('.task-inline')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
