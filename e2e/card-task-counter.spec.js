// Счётчик задач на карточке доски: без точек и подписей.
// Задач нет — жёлтый «0»; в срок — зелёный «через сколько × сколько»; просрочено — магента «на сколько × сколько»;
// есть и те и другие — обе плашки.
import { test, expect, uniqueName } from './fixtures.js';
import { card, WIDE } from './board.js';

const HOUR = 36e5;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();

test('карточка доски: счётчик задач — 0, срок ближайшей и просрочка с числом задач', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Счётчик') });
  const [first] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const deal = async name => ({ ...(await api.createDeal(name, first.id)), name });
  const empty = await deal(uniqueName('Без задач'));
  const soon = await deal(uniqueName('В срок'));
  const late = await deal(uniqueName('Просрочено'));
  await api.post('/api/tasks', { title: 'Ближайшая', deal_id: soon.id, due_at: at(49) });
  await api.post('/api/tasks', { title: 'Следом', deal_id: soon.id, due_at: at(120) });
  await api.post('/api/tasks', { title: 'Старая', deal_id: late.id, due_at: at(-73) });
  await api.post('/api/tasks', { title: 'Свежая', deal_id: late.id, due_at: at(-5) });
  await api.post('/api/tasks', { title: 'Будущая', deal_id: late.id, due_at: at(30) });
  await page.goto(`/deals?pipeline=${pipeline.id}`);

  const counter = (deal, kind) => card(page, deal.name).locator(`.card-task-status.${kind}`);
  await expect(counter(empty, 'none')).toHaveText('0');
  await expect(card(page, empty.name).locator('.card-task-status')).toHaveCount(1);
  await expect(counter(soon, 'upcoming')).toHaveText('2 дн × 2');
  await expect(card(page, soon.name).locator('.card-task-status')).toHaveCount(1);
  // просрочены две, одна в срок — обе плашки рядом: зелёная, потом магента
  await expect(card(page, late.name).locator('.card-task-status')).toHaveText(['1 дн', '3 дн × 2']);
  await expect(counter(late, 'overdue')).toHaveAttribute('title', /Просрочено: 2/);
  // точек и прежних подписей нет
  await expect(page.locator('.deal-card .card-task-status i')).toHaveCount(0);
  await expect(page.locator('.deal-card').getByText(/^(Нет задач|Просрочено|Сегодня)$/)).toHaveCount(0);
});
