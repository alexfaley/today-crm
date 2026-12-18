// «Открыть в новой вкладке».
// Пункты меню и «Объект» задачи — настоящие ссылки: меню браузера, Cmd/Ctrl-щелчок и средняя кнопка работают сами,
// обычный щелчок — как раньше, без перезагрузки. Строка задачи, карточка линии и событие календаря — своё меню.
import { test, expect, uniqueName, openSettingsSection } from './fixtures.js';
import { WIDE } from './board.js';

const nav = (page, name) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}( \\d+)*$`) });
const menu = (page, title) => page.locator('.hover-menu').filter({ has: page.getByRole('heading', { name: title }) });

test('меню: пункты — ссылки на тот же экран; обычный щелчок — без перезагрузки', async ({ page, context }) => {
  await page.setViewportSize(WIDE);
  const [pipeline] = await (await page.request.get('/api/pipelines')).json();
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  await page.evaluate(() => (window.sameDocument = true));
  await expect(nav(page, 'Задачи')).toHaveAttribute('href', '/tasks');
  await expect(nav(page, 'Сделки')).toHaveAttribute('href', `/deals?pipeline=${pipeline.id}`);
  await expect(nav(page, 'Поиск')).toHaveAttribute('href', '/search');
  await expect(nav(page, 'База')).toHaveAttribute('href', '/contacts');
  await expect(nav(page, 'Настройки')).toHaveAttribute('href', '/settings');
  const important = await nav(page, 'Важные').getAttribute('href');
  expect(new URL(important, page.url()).searchParams.get('f')).toBe('{"important":true}');

  await nav(page, 'Задачи').click();
  await expect(page).toHaveURL(/\/tasks$/);
  expect(await page.evaluate(() => window.sameDocument)).toBe(true);

  // адрес «Важных» в новой вкладке открывает важные задачи, как щелчок по пункту
  const fresh = await context.newPage();
  await fresh.setViewportSize(WIDE);
  await fresh.goto(important);
  await expect(fresh.getByRole('button', { name: 'Важные задачи', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(fresh.locator('.side .nav-item.active')).toHaveText(/^Важные/);
  await fresh.close();
});

test('подменю: вкладки задач, отчётов и разделы настроек — ссылки, адрес открывает тот же экран', async ({
  page,
  context,
}) => {
  await page.setViewportSize(WIDE);
  await page.goto('/deals');
  await nav(page, 'Задачи').hover();
  await expect(menu(page, 'ЗАДАЧИ').getByRole('link', { name: /Просроченные/ })).toHaveAttribute(
    'href',
    '/tasks?state=overdue',
  );
  // «Новая задача» — действие, не адрес
  await expect(menu(page, 'ЗАДАЧИ').getByRole('button', { name: /Новая задача/ })).toBeVisible();
  await page.mouse.move(900, 500);
  await nav(page, 'Настройки').hover();
  const trash = await menu(page, 'НАСТРОЙКИ').getByRole('link', { name: 'Корзина' }).getAttribute('href');
  expect(trash).toBe('/settings#trash');
  await page.mouse.move(900, 500);
  await nav(page, 'Отчёты').hover();
  const control = await menu(page, 'ОТЧЁТЫ').getByRole('link', { name: 'Контроль менеджера' }).getAttribute('href');

  const fresh = await context.newPage();
  await fresh.setViewportSize(WIDE);
  await fresh.goto('/tasks?state=overdue');
  await expect(fresh.getByRole('tab', { name: 'Просроченные' })).toHaveAttribute('aria-selected', 'true');
  await fresh.goto(trash);
  await expect(fresh.locator('.settings-toolbar strong')).toHaveText('КОРЗИНА');
  // другой раздел щелчком — якорь прежнего уходит из адреса
  await openSettingsSection(fresh, 'Общие настройки');
  await expect(fresh).toHaveURL(/\/settings$/);
  await fresh.goto(control);
  await expect(fresh.getByRole('tab', { name: 'Контроль менеджера' })).toHaveAttribute('aria-selected', 'true');
  await fresh.close();
});

test('задачи: «Объект» — ссылка, правая кнопка по строке, карточке и событию — «Открыть в новой вкладке»', async ({
  page,
  api,
  context,
}) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const name = uniqueName('Во вкладке');
  const deal = await api.createDeal(name, stage.id);
  const title = uniqueName('Позвонить во вкладке');
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  await page.goto('/tasks');
  await page.getByLabel('Поиск и фильтр').fill(title);
  const row = page.locator(`.tc-task-data[data-task-id="${task.id}"]`);
  await expect(row.getByRole('link', { name, exact: true })).toHaveAttribute('href', `/deals/${deal.id}`);

  // правая кнопка по тексту задачи — своё меню; пункт открывает сделку в новой вкладке
  const openedFrom = async locator => {
    await locator.click({ button: 'right' });
    const item = page.getByRole('menuitem', { name: 'Открыть в новой вкладке' });
    await expect(item).toBeVisible();
    const [tab] = await Promise.all([context.waitForEvent('page'), item.click()]);
    await expect(tab).toHaveURL(new RegExp(`/deals/${deal.id}$`));
    await expect(tab.getByText(name).first()).toBeVisible();
    await tab.close();
    await expect(item).toHaveCount(0);
  };
  await openedFrom(row.getByRole('button', { name: title }));
  // Esc закрывает меню, страница на месте
  await row.getByRole('button', { name: title }).click({ button: 'right' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: 'Открыть в новой вкладке' })).toHaveCount(0);
  await expect(page).toHaveURL(/\/tasks/);

  // обычный щелчок по «Объекту» — сделка в этой же вкладке
  await row.getByRole('link', { name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}$`));
  await page.getByTitle('К сделкам').click();
  await expect(page).toHaveURL(/\/tasks/);

  await page.getByRole('button', { name: 'Линия задач' }).click();
  const card = page.locator(`.task-board-card[data-task-id="${task.id}"]`);
  await expect(card.getByRole('link', { name, exact: true })).toHaveAttribute('href', `/deals/${deal.id}`);
  await openedFrom(card.locator('.task-description'));

  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await openedFrom(page.locator('.tc-calendar-event', { hasText: title }).first());
});
