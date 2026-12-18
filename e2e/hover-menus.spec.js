// Меню боковой панели по наведению: «Сделки» — воронки, щелчок — последняя воронка; «Задачи» —
// вкладки экрана задач со счётчиками, важные первыми; «База», «Отчёты», «Настройки» — свои разделы;
// «Поиск» — первым «Открыть поиск», под ним недавно открытое; «+ Новая …» открывает форму с любого экрана.
import { test, expect, uniqueName } from './fixtures.js';

// к имени пункта прибавляются числа со значков: «Настройки 2», «Задачи 2 3» (просроченные и на сегодня)
const nav = (page, name) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}( \\d+)*$`) });
const menu = (page, title) => page.locator('.hover-menu').filter({ has: page.getByRole('heading', { name: title }) });

test('«Сделки»: наведение — меню воронок, щелчок — последняя воронка; «+ Новая сделка» — форма', async ({
  page,
  api,
}) => {
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Последняя') });
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  await nav(page, 'Задачи').click();
  await expect(page).toHaveURL(/\/tasks/);
  await nav(page, 'Сделки').hover();
  await expect(page.locator('.pipeline-menu')).toBeVisible();
  await page.mouse.move(900, 500);
  await expect(page.locator('.pipeline-menu')).toHaveCount(0);
  await nav(page, 'Сделки').click();
  await expect(page).toHaveURL(new RegExp(`/deals\\?pipeline=${pipeline.id}$`));
  await page.mouse.move(900, 500); // после щелчка меню само не всплывает — только при новом наведении
  await nav(page, 'Сделки').hover();
  await page.locator('.pipeline-menu').getByRole('button', { name: 'Новая сделка' }).click();
  await expect(page.locator('.pipeline-menu')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Новая сделка' })).toBeVisible();
});

test('«Задачи»: вкладки со счётчиками, важные первыми; пункт открывает вкладку; «Сделки без задач» — список', async ({
  page,
}) => {
  await page.goto('/deals');
  await nav(page, 'Задачи').hover();
  const tasks = menu(page, 'ЗАДАЧИ');
  await expect(tasks.locator(':is(a, button) .section-menu-label')).toHaveText([
    'Важные задачи',
    'Активные',
    'Просроченные',
    'На сегодня',
    'Завершённые',
    'Все',
    'Сделки без задач',
    'Новая задача',
  ]);
  await expect(tasks.locator('.section-menu-count.is-overdue')).toHaveText(/^\d+$/);
  await tasks.getByRole('link', { name: /Просроченные/ }).click();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(page.getByRole('tab', { name: 'Просроченные' })).toHaveAttribute('aria-selected', 'true');

  await nav(page, 'Задачи').hover();
  await menu(page, 'ЗАДАЧИ')
    .getByRole('link', { name: /Сделки без задач/ })
    .click();
  await expect(page).toHaveURL(/\/deals\/all/);
  await expect(
    page.locator('.search-chip, .filter-chip').filter({ hasText: 'Задачи: без открытых задач' }),
  ).toBeVisible();
});

test('«Отчёты», «Настройки», «База»: пункт подменю открывает свой раздел', async ({ page }) => {
  await page.goto('/deals');
  await nav(page, 'Отчёты').hover();
  await menu(page, 'ОТЧЁТЫ').getByRole('link', { name: 'Контроль менеджера' }).click();
  await expect(page.getByRole('tab', { name: 'Контроль менеджера' })).toHaveAttribute('aria-selected', 'true');
  await nav(page, 'Отчёты').hover();
  await menu(page, 'ОТЧЁТЫ').getByRole('link', { name: 'Директору' }).click();
  await expect(page.getByRole('tab', { name: 'Директору' })).toHaveAttribute('aria-selected', 'true');

  await nav(page, 'Настройки').hover();
  await menu(page, 'НАСТРОЙКИ').getByRole('link', { name: 'Корзина' }).click();
  await expect(page.locator('.settings-nav button.active')).toHaveText(/Корзина/);

  await nav(page, 'База').hover();
  await menu(page, 'БАЗА').getByRole('link', { name: 'Компании', exact: true }).click();
  await expect(page).toHaveURL(/\/companies$/);
  await page.mouse.move(900, 500);
  await expect(menu(page, 'БАЗА').getByRole('link', { name: 'Компании', exact: true })).toHaveCount(0);
  await nav(page, 'Задачи').click();
  await nav(page, 'База').click();
  await expect(page).toHaveURL(/\/contacts$/);
});

test('«Поиск»: недавно открытая сделка в подменю и открывается из него', async ({ page, api }) => {
  const [first] = await api.stages();
  const name = uniqueName('Недавняя');
  const deal = await api.createDeal(name, first.id);
  await page.goto(`/deals/${deal.id}`);
  await expect(page.getByText(name).first()).toBeVisible();
  await page.goto('/tasks');
  await nav(page, 'Поиск').hover();
  const recent = menu(page, 'ПОИСК');
  await expect(recent.getByRole('link').first()).toHaveText(/Открыть поиск/); // поиск всегда первым
  await expect(recent.getByRole('link', { name: new RegExp(name) })).toBeVisible();
  await recent.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}$`));
});

test('повторный щелчок по пункту открытого раздела открывает его подменю, ещё один — закрывает', async ({ page }) => {
  await page.goto('/tasks');
  await nav(page, 'Сделки').click();
  await expect(page).toHaveURL(/\/deals/);
  await expect(page.locator('.pipeline-menu')).toHaveCount(0);
  await nav(page, 'Сделки').click();
  await expect(page.locator('.pipeline-menu')).toBeVisible();
  await nav(page, 'Сделки').click();
  await expect(page.locator('.pipeline-menu')).toHaveCount(0);

  await nav(page, 'Отчёты').click();
  await expect(page).toHaveURL(/\/reports/);
  await nav(page, 'Отчёты').click();
  await expect(menu(page, 'ОТЧЁТЫ').getByRole('link', { name: 'Журнал действий' })).toBeVisible();
});
