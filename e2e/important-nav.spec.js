// Пункт меню «Важные»: личный раздел. Флажок залит зелёным, если есть мои важные на сегодня,
// малиновым — если есть мои важные просроченные; счётчики — только число; щелчок открывает только мои важные задачи.
import { test, expect, uniqueName } from './fixtures.js';

test('«Важные»: флажок и счётчики по моим важным задачам, щелчок — только мои', async ({ browser, api }) => {
  const now = new Date();
  test.skip(now.getHours() >= 22, 'нужен запас до конца дня для задачи «на сегодня»');
  const roles = await api.get('/api/roles');
  const owner = roles.find(r => r.builtin === 'owner');
  const email = `important-${Date.now().toString(36)}${process.pid}@example.test`;
  const password = 'important-nav-password';
  const me = await api.post('/api/users', { name: uniqueName('Важный'), email, password, role_id: owner.id });
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Важная сделка'), stage.id);
  const hours = h => new Date(Date.now() + h * 3600_000).toISOString();
  const task = (title, due, ownerId, important = true) =>
    api.post('/api/tasks', { title, deal_id: deal.id, due_at: due, owner_id: ownerId, important });

  const context = await browser.newContext({
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.request.post('/api/login', { data: { email, password } });
  const item = page.locator('.side .nav-important');
  const flag = item.locator('.nav-status-icon');

  await page.goto('/');
  await expect(item).toBeVisible();
  await expect(flag).not.toHaveClass(/is-today|is-late/);
  await expect(item.locator('.nav-count')).toHaveCount(0);

  // чужая важная просроченная и моя обычная не считаются
  await task(uniqueName('Чужая важная'), hours(-2), null);
  await task(uniqueName('Моя обычная'), hours(1), me.id, false);
  const mine = uniqueName('Моя на сегодня');
  await task(mine, hours(1), me.id);
  await page.goto('/');
  await expect(flag).toHaveClass(/is-today/);
  await expect(item.locator('.nav-count')).toHaveText(['1']);

  const late = uniqueName('Моя просроченная');
  await task(late, hours(-3), me.id);
  await page.goto('/');
  await expect(flag).toHaveClass(/is-late/);
  await expect(item.locator('.nav-count.is-late')).toHaveText('1');
  await expect(item.locator('.nav-count:not(.is-late)')).toHaveText('1');

  // «Задачи»: те же правила по всем моим открытым — просроченная (чужая не в счёт) красит галочку малиновым
  const tasksItem = page.locator('.side .nav-item').filter({ hasText: 'Задачи' });
  await expect(tasksItem.locator('.nav-status-icon')).toHaveClass(/is-late/);
  await expect(tasksItem.locator('.nav-count.is-late')).toHaveText('1');
  await expect(tasksItem.locator('.nav-count:not(.is-late)')).toHaveText('2');

  await item.click();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(item).toHaveClass(/active/);
  await expect(page.getByText(mine)).toBeVisible();
  await expect(page.getByText(late)).toBeVisible();
  await expect(page.getByText('Чужая важная')).toHaveCount(0);
  await expect(page.getByText('Моя обычная')).toHaveCount(0);
  await context.close();
});
