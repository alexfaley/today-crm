// Счётчик пунктов чек-листа «2/5» в календаре и быстром окне сделки:
// у задачи без пунктов счётчика нет, все отмечены — зелёным; из окна календаря «5/5» доходит до события без перезагрузки.
import { test, expect, uniqueName } from './fixtures.js';
import { card, WIDE } from './board.js';

const SHOTS = process.env.CK_SHOTS || '';
const shot = (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}` });
const today = () => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d.toISOString();
};

async function dealWithChecklist(api, title) {
  const [stage] = await api.stages();
  const name = uniqueName('Счётчик');
  const deal = { ...(await api.createDeal(name, stage.id)), name };
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: today(),
    checklist: ['Раз', 'Два', 'Три'],
  });
  const [first] = (await api.get(`/api/tasks/${task.id}/checklist`)).items;
  await api.patch(`/api/tasks/${task.id}/checklist/${first.id}`, { done: true });
  const plain = await api.post('/api/tasks', { title: title + ' без пунктов', deal_id: deal.id, due_at: today() });
  return { deal, task, plain };
}

test('календарь: «1/3» в событии, из окна задачи «3/3» зелёным без перезагрузки', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const title = uniqueName('Календарь счёт');
  const { task } = await dealWithChecklist(api, title);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await page.getByLabel('Поиск и фильтр').fill(title);
  const event = page.locator('.tc-calendar-event', { hasText: title + ' без' });
  await expect(event).toBeVisible();
  await expect(event.locator('.task-badge')).toHaveCount(0);
  const withList = page.locator('.tc-calendar-event', { hasText: title }).filter({ hasNotText: 'без пунктов' });
  await expect(withList.locator('.task-badge')).toHaveText('1/3');
  await shot(page, 'task-7-calendar-light.png');

  await withList.click();
  const dialog = page.getByRole('dialog', { name: /Завершить задачу|Результат задачи/ });
  const rows = dialog.locator('.task-checklist-row:has(input[type=checkbox])');
  await expect(rows).toHaveCount(3);
  await rows.nth(1).getByRole('checkbox').check();
  await rows.nth(2).getByRole('checkbox').check();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(withList.locator('.task-badge')).toHaveText('3/3');
  await expect(withList.locator('.task-badge.is-all')).toHaveCount(1);
  // отметки из окна записаны на сервере
  const { items } = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(items.map(i => !!i.done_at)).toEqual([true, true, true]);
});

test('календарь: после правки пунктов в списке счётчик события свежий, не тот, что пришёл из окна', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const title = uniqueName('Календарь свежий');
  const { task } = await dealWithChecklist(api, title);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await page.getByLabel('Поиск и фильтр').fill(title);
  const event = page.locator('.tc-calendar-event', { hasText: title }).filter({ hasNotText: 'без пунктов' });
  await expect(event.locator('.task-badge')).toHaveText('1/3');
  // окно задачи: отметить второй пункт — «2/3» приходит в календарь из окна
  await event.click();
  const dialog = page.getByRole('dialog', { name: /Завершить задачу|Результат задачи/ });
  await dialog.locator('.task-checklist-row:has(input[type=checkbox])').nth(1).getByRole('checkbox').check();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(event.locator('.task-badge')).toHaveText('2/3');
  // список: в блоке задачи отметить третий пункт
  await page.getByRole('button', { name: 'Список задач' }).click();
  const line = page.locator(`.tc-task-data[data-task-id="${task.id}"]`);
  await expect(line.locator('.task-badge')).toHaveText('2/3');
  await line.getByRole('button', { name: title }).click();
  const block = page.locator(`.task-inline[data-block-task-id="${task.id}"]`);
  await block.locator('.task-checklist-row input[type=checkbox]').nth(2).check();
  await expect(line.locator('.task-badge')).toHaveText('3/3');
  // снова календарь: «3/3» с сервера, прежнее «2/3» из окна забыто
  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await expect(event.locator('.task-badge')).toHaveText('3/3');
  await expect(event.locator('.task-badge.is-all')).toHaveCount(1);
});

test('быстрое окно сделки: «1/3» у задачи с пунктами, у задачи без пунктов счётчика нет', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const title = uniqueName('Окно счёт');
  const { deal } = await dealWithChecklist(api, title);
  await page.goto('/deals');
  await card(page, deal.name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${deal.name}` });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: /^Все/ }).click();
  await expect(panel.locator('.dqp-task')).toHaveCount(2);
  const withList = panel.locator('.dqp-task', { hasText: title }).filter({ hasNotText: 'без пунктов' });
  await expect(withList.locator('.task-badge')).toHaveText('1/3');
  await expect(panel.locator('.dqp-task', { hasText: 'без пунктов' }).locator('.task-badge')).toHaveCount(0);
  await shot(page, 'task-7-quick-light.png');
});

test.describe('телефон', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  test('375 px: «1/3» в задачах сделки, страница не шире экрана', async ({ page, api }) => {
    const title = uniqueName('Телефон счёт');
    const { deal } = await dealWithChecklist(api, title);
    await page.goto(`/deals/${deal.id}`);
    const row = page.locator('.phone-tasks .open-task', { hasText: title }).filter({ hasNotText: 'без пунктов' });
    await expect(row.locator('.task-badge')).toHaveText('1/3');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});
