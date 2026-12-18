// «Задачи»: фильтр «Менеджеры» стоит первым и по умолчанию подписан «Мои задачи»: значок меню
// считает личные задачи, и список по щелчку на пункт показывает те же. «Все менеджеры» открывает чужие задачи.
import { test, expect, uniqueName } from './fixtures.js';

test('«Задачи»: по умолчанию «Мои задачи», цифры сходятся со значком, «Все менеджеры» показывает чужие', async ({
  browser,
  api,
}) => {
  const roles = await api.get('/api/roles');
  const owner = roles.find(r => r.builtin === 'owner');
  const email = `mine-${Date.now().toString(36)}${process.pid}@example.test`;
  const password = 'tasks-mine-password';
  const me = await api.post('/api/users', { name: uniqueName('Свой'), email, password, role_id: owner.id });
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Сделка задач'), stage.id);
  const ago = h => new Date(Date.now() - h * 3600_000).toISOString();
  const task = (title, ownerId) =>
    api.post('/api/tasks', { title, deal_id: deal.id, due_at: ago(17520), owner_id: ownerId });
  const mineA = uniqueName('Моя просрочка А');
  const mineB = uniqueName('Моя просрочка Б');
  const foreign = uniqueName('Чужая просрочка');
  await task(mineA, me.id);
  await task(mineB, me.id);
  await task(foreign, null);

  const context = await browser.newContext({
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.request.post('/api/login', { data: { email, password } });
  await page.goto('/');
  const tasksItem = page.locator('.side .nav-item').filter({ hasText: 'Задачи' });
  const badge = Number(await tasksItem.locator('.nav-count.is-late').innerText());
  expect(badge).toBe(2);
  await tasksItem.click();
  await expect(page).toHaveURL(/\/tasks/);

  // «Менеджеры» — первая в ряду фильтров, до «Активные»; на кнопке «Мои задачи»
  const bar = page.locator('.tc-task-state');
  const owners = bar.locator('.task-quick-pick').first();
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();
  const first = await bar.locator('> *').first().boundingBox();
  const tabs = await bar.locator('.task-quick-tabs').boundingBox();
  expect(first.x).toBeLessThan(tabs.x);
  expect((await owners.boundingBox()).x).toBeLessThan(tabs.x);

  await page.getByRole('tab', { name: 'Просроченные' }).click();
  await expect(page.locator('.tc-task-row:not(.tc-task-head)')).toHaveCount(badge);
  await expect(page.getByText(mineA)).toBeVisible();
  await expect(page.getByText(foreign)).toHaveCount(0);

  // «Все менеджеры» — одним щелчком видны и чужие задачи
  await owners.getByRole('button', { name: 'Мои задачи' }).click();
  await owners.getByRole('button', { name: 'Все менеджеры' }).click();
  await expect(page.getByText(foreign)).toBeVisible();
  await expect(page.getByText(mineA)).toBeVisible();
  await expect(owners.getByRole('button', { name: 'Менеджеры' })).toBeVisible();

  // обратно на «Мои задачи»
  await owners.getByRole('button', { name: 'Менеджеры' }).click();
  await owners.getByRole('button', { name: 'Мои задачи' }).click();
  await expect(page.getByText(foreign)).toHaveCount(0);
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();

  // явный фильтр менеджеров в адресе уважается: «все» (owners: []) остаётся «все» после перезагрузки
  await owners.getByRole('button', { name: 'Мои задачи' }).click();
  await owners.getByRole('button', { name: 'Все менеджеры' }).click();
  await expect(page).toHaveURL(/owners/);
  await page.reload();
  await expect(page.getByText(foreign)).toBeVisible();
  await context.close();
});

// цифры в раскрытом меню «Задачи» и сбросы фильтров возвращают «Мои задачи», а не «Все менеджеры»
test('«Задачи»: цифры меню — по моим задачам, все сбросы возвращают «Мои задачи»', async ({ browser, api }) => {
  const roles = await api.get('/api/roles');
  const owner = roles.find(r => r.builtin === 'owner');
  const email = `reset-${Date.now().toString(36)}${process.pid}@example.test`;
  const password = 'tasks-reset-password';
  const me = await api.post('/api/users', { name: uniqueName('Сброс'), email, password, role_id: owner.id });
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Сделка сброса'), stage.id);
  const ago = h => new Date(Date.now() - h * 3600_000).toISOString();
  for (const [title, ownerId] of [
    ['Моя А', me.id],
    ['Моя Б', me.id],
    ['Чужая', null],
  ])
    await api.post('/api/tasks', { title: uniqueName(title), deal_id: deal.id, due_at: ago(3), owner_id: ownerId });

  const context = await browser.newContext({
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.request.post('/api/login', { data: { email, password } });
  await page.goto('/deals');
  const navTasks = page.getByRole('navigation').getByRole('link', { name: /^Задачи( \d+)*$/ });
  await navTasks.hover();
  const menu = page.locator('.hover-menu').filter({ has: page.getByRole('heading', { name: 'ЗАДАЧИ' }) });
  await expect(menu.locator('.section-menu-count.is-overdue').first()).toHaveText('2');
  await menu.getByRole('link', { name: /Просроченные/ }).click();
  const owners = page.locator('.tc-task-state .task-quick-pick').first();
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();

  // «Сбросить фильтры» над списком: тип задачи выбран, сброс возвращает «Мои задачи»
  await owners.getByRole('button', { name: 'Мои задачи' }).click();
  await owners.getByRole('button', { name: 'Все менеджеры' }).click();
  await page
    .locator('.tc-task-state')
    .getByRole('button', { name: /^Тип задачи/ })
    .click();
  await page.getByRole('button', { name: 'Снять всё' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();
  // окно фильтра: готовый набор и «Сбросить» оставляют «Мои задачи»
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  const filter = page.getByRole('region', { name: 'Фильтр задач' });
  await filter.getByRole('button', { name: 'Просроченные задачи' }).click();
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await filter.getByRole('button', { name: /Сбросить$/ }).click();
  await expect(owners.getByRole('button', { name: 'Мои задачи' })).toBeVisible();
  await context.close();
});
