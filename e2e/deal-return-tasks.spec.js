// Открыли сделку из «Задач» (с фильтром по воронке) — выход из сделки возвращает в «Задачи»
// с тем же фильтром, а не на доску воронки
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('сделка, открытая из «Задач», возвращает в «Задачи»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const name = uniqueName('Из задач');
  const deal = await api.createDeal(name, stage.id);
  const due = new Date(Date.now() + 3600_000).toISOString();
  await api.post('/api/tasks', { title: uniqueName('Позвонить'), deal_id: deal.id, due_at: due });
  await page.goto('/tasks');
  await page.getByRole('link', { name, exact: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}$`));
  await page.getByTitle('К сделкам').click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole('link', { name, exact: true }).first()).toBeVisible();
});

// Возвращать «примерно на ту же строку» — задачу могли закрыть, и её строки уже нет
test('из сделки — к той же строке задач, а если задачу закрыли — к соседней на её месте', async ({ page, api }) => {
  await page.setViewportSize({ width: 1600, height: 700 });
  const [stage] = await api.stages();
  const key = uniqueName('Строка');
  const base = Date.now() + 30 * 86400_000; // далеко в будущем: свои задачи идут подряд в конце списка
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const deal = await api.createDeal(`${key} ${String(i).padStart(2, '0')}`, stage.id);
    const task = await api.post('/api/tasks', {
      title: `${key} задача ${i}`,
      deal_id: deal.id,
      due_at: new Date(base + i * 60_000).toISOString(),
    });
    rows.push({ deal, task, name: `${key} ${String(i).padStart(2, '0')}` });
  }
  // возврат в «Задачи» с тем же поиском: путь /tasks, в адресе только поиск (адрес = фильтр, src/main.jsx). Поиск
  // дописывается в адрес через 300 мс после возврата, поэтому ждём адрес целиком: проверка «путь без условий» сразу
  // после щелчка проходила или нет в зависимости от скорости машины (WebKit в CI)
  const backInTasks = url =>
    url.pathname.endsWith('/tasks') && url.search === '?' + new URLSearchParams({ q: key }).toString();
  const inView = async locator =>
    locator.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    });
  await page.goto('/tasks');
  // только свои задачи: поиск по ключу (он тоже должен остаться после возврата)
  await page.getByLabel('Поиск и фильтр').fill(key);
  await expect(page.getByRole('link', { name: rows[0].name, exact: true })).toBeVisible();
  const target = rows[30];
  const link = page.getByRole('link', { name: target.name, exact: true });
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/deals/${target.deal.id}$`));
  await page.getByTitle('К сделкам').click();
  await expect(page).toHaveURL(backInTasks);
  await expect(page.getByLabel('Поиск и фильтр')).toHaveValue(key);
  await expect.poll(() => inView(page.getByRole('link', { name: target.name, exact: true }))).toBe(true);

  // задачу закрыли, пока смотрели сделку: строки нет, возвращаемся к соседней
  const next = rows[20];
  await page.getByRole('link', { name: next.name, exact: true }).scrollIntoViewIfNeeded();
  await page.getByRole('link', { name: next.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/deals/${next.deal.id}$`));
  await api.patch(`/api/tasks/${next.task.id}`, { completed: true });
  await page.getByTitle('К сделкам').click();
  await expect(page).toHaveURL(backInTasks);
  await expect(page.getByRole('link', { name: next.name, exact: true })).toHaveCount(0);
  await expect.poll(() => inView(page.getByRole('link', { name: rows[21].name, exact: true }))).toBe(true);
});
