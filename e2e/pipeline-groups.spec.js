// Группы воронок. Тесты двигают только свои воронки в конце списка:
// первая воронка остаётся первой, на неё опираются соседние тесты (api.stages(0) в fixtures.js).
import { exclusiveOrderTest as test, expect, uniqueName, drag } from './fixtures.js';
import { buildMenu, toOrderItems } from '../src/pipeline-tree.js';

// свои воронки — в свою группу, остальной порядок как есть; соседние тесты могут создать воронку между чтением
// и записью, тогда сервер отвечает 400 — читаем заново
async function putIntoGroup(api, groupId, ids) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [pipelines, groups] = await Promise.all([api.get('/api/pipelines'), api.get('/api/pipeline-groups')]);
    const items = toOrderItems(buildMenu(pipelines, groups, { canEditPipelines: true }).items)
      .map(item => (item.group == null ? item : { ...item, pipelines: item.pipelines.filter(id => !ids.includes(id)) }))
      .filter(item => !ids.includes(item.pipeline))
      .map(item => (item.group === groupId ? { group: groupId, pipelines: ids } : item));
    const response = await api.request.fetch('/api/pipeline-order', { method: 'PUT', data: { items } });
    if (response.ok()) return;
  }
  throw new Error('порядок воронок не записан');
}

test('выбор воронки показывает подзаголовок группы и её воронки', async ({ page, api }) => {
  const groupName = uniqueName('Группа'),
    first = uniqueName('Воронка группы'),
    second = uniqueName('Воронка группы');
  const a = await api.post('/api/pipelines', { name: first }),
    b = await api.post('/api/pipelines', { name: second });
  const group = await api.post('/api/pipeline-groups', { name: groupName });
  await putIntoGroup(api, group.id, [a.id, b.id]);
  try {
    await page.goto('/');
    const picker = page.getByTitle('Выбрать воронку').first();
    await picker.click();
    const list = page.getByRole('listbox', { name: 'Воронки' });
    await expect(list.getByText(groupName, { exact: true })).toBeVisible();
    await expect(list.getByRole('option', { name: groupName })).toHaveCount(0);
    const text = await list.innerText();
    expect(text.indexOf(groupName)).toBeLessThan(text.indexOf(first));
    expect(text.indexOf(first)).toBeLessThan(text.indexOf(second));
    await list.getByRole('option', { name: first }).click();
    await expect(picker).toContainText(first.toUpperCase());
  } finally {
    await api.request.fetch(`/api/pipeline-groups/${group.id}`, { method: 'DELETE' });
  }
});

test('группа: создать из «+», открыть колонку, переименовать, удалить', async ({ page, api }) => {
  const groupName = uniqueName('Группа'),
    renamed = uniqueName('Переименована'),
    inner = uniqueName('Воронка в группе');
  const pipeline = await api.post('/api/pipelines', { name: inner });
  await page.goto('/');
  const openMenu = () => page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await openMenu();
  // «Новая группа» — свой значок слева от «+» (без всплывающего меню)
  await page.getByRole('button', { name: 'Новая группа', exact: true }).click();
  const input = page.getByLabel('Новое название группы Новая группа');
  await expect(input).toBeFocused();
  await input.fill(groupName);
  await input.press('Enter');
  const toggle = page.getByRole('button', { name: new RegExp(`^${groupName}`) });
  await expect(toggle).toBeVisible();
  await expect(toggle).toContainText('0');
  const group = (await api.get('/api/pipeline-groups')).find(g => g.name === groupName);
  try {
    await putIntoGroup(api, group.id, [pipeline.id]);
    await page.reload();
    await openMenu();
    await page.getByRole('button', { name: new RegExp(`^${groupName}`) }).hover();
    const column = page.getByRole('region', { name: `Группа ${groupName}` });
    await expect(column.getByRole('heading', { name: groupName })).toBeVisible();
    await expect(column.getByRole('link', { name: inner, exact: true })).toBeVisible();

    await page.locator('.pipeline-group-row', { hasText: groupName }).hover();
    await page.getByRole('button', { name: `Переименовать группу: ${groupName}` }).click();
    await page.getByLabel(`Новое название группы ${groupName}`).fill(renamed);
    await page.getByLabel(`Новое название группы ${groupName}`).press('Enter');
    await expect(page.getByRole('button', { name: new RegExp(`^${renamed}`) })).toBeVisible();

    await page.locator('.pipeline-group-row', { hasText: renamed }).hover();
    await page.getByRole('button', { name: `Удалить группу: ${renamed}` }).click();
    await page.getByRole('button', { name: 'Удалить', exact: true }).click();
    await expect.poll(async () => (await api.get('/api/pipeline-groups')).some(g => g.id === group.id)).toBe(false);
    expect((await api.get('/api/pipelines')).find(p => p.id === pipeline.id).group_id).toBeNull();
    await expect(page.getByRole('link', { name: inner, exact: true })).toBeVisible();
  } finally {
    await api.request.fetch(`/api/pipeline-groups/${group.id}`, { method: 'DELETE' });
  }
});

test('администратор перетаскивает воронку в группу, внутри группы и обратно', async ({ page, api }) => {
  const [n1, n2, n3] = [1, 2, 3].map(i => uniqueName(`П${i}`));
  const p1 = await api.post('/api/pipelines', { name: n1 }),
    p2 = await api.post('/api/pipelines', { name: n2 }),
    p3 = await api.post('/api/pipelines', { name: n3 });
  const groupName = uniqueName('Группа');
  const group = await api.post('/api/pipeline-groups', { name: groupName });
  const groupOf = async id => (await api.get('/api/pipelines')).find(p => p.id === id).group_id;
  try {
    await page.goto('/');
    await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
    const menu = page.locator('.pipeline-menu');
    const plaque = menu.locator('.pipeline-group-row', { hasText: groupName });
    const mainRow = name =>
      page.locator('.pipeline-menu > .pipeline-menu-scroll .pipeline-menu-row', { hasText: name });
    const column = page.getByRole('region', { name: `Группа ${groupName}` });

    await drag(page, mainRow(n1), plaque);
    await expect.poll(() => groupOf(p1.id)).toBe(group.id);
    await drag(page, mainRow(n2), plaque);
    await expect.poll(() => groupOf(p2.id)).toBe(group.id);
    await plaque.hover();
    const inColumn = name => column.locator('.pipeline-menu-row', { hasText: name });
    await expect(inColumn(n2)).toBeVisible();
    await drag(page, inColumn(n2), inColumn(n1), { x: 20, y: 4 });
    await expect
      .poll(async () => {
        const all = await api.get('/api/pipelines');
        return all
          .filter(p => p.group_id === group.id)
          .sort((a, b) => a.sort_order - b.sort_order)
          .map(p => p.id);
      })
      .toEqual([p2.id, p1.id]);

    await plaque.hover();
    await drag(page, inColumn(n1), mainRow(n3), { x: 20, y: 30 });
    await expect.poll(() => groupOf(p1.id)).toBeNull();
    const order = async () => (await api.get('/api/pipelines')).find(p => p.id === p1.id).sort_order;
    expect(await order()).toBe((await api.get('/api/pipelines')).find(p => p.id === p3.id).sort_order + 1);

    await page.reload();
    await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
    await expect(mainRow(n1)).toBeVisible();

    // сервер отказал — меню возвращает прежний порядок и показывает ошибку
    await page.route('**/api/pipeline-order', route =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Порядок не записан' }),
      }),
    );
    await drag(page, mainRow(n3), plaque);
    await expect(page.getByText('Порядок не записан')).toBeVisible();
    await expect(mainRow(n3)).toBeVisible();
    expect(await groupOf(p3.id)).toBeNull();
  } finally {
    await api.request.fetch(`/api/pipeline-groups/${group.id}`, { method: 'DELETE' });
  }
});

// верх и низ плашки — места в общем списке, середина — в группу; меню, не знающее о новой
// воронке (её создал другой администратор), повторяет ход по свежим данным
test('воронку ставят над и под плашкой группы, устаревшее меню повторяет ход', async ({ page, api }) => {
  const n1 = uniqueName('Над'),
    n2 = uniqueName('Под');
  const p1 = await api.post('/api/pipelines', { name: n1 });
  const group = await api.post('/api/pipeline-groups', { name: uniqueName('Группа') });
  const p2 = await api.post('/api/pipelines', { name: n2 });
  const state = async () => {
    const [all, groups] = await Promise.all([api.get('/api/pipelines'), api.get('/api/pipeline-groups')]);
    const at = id => all.find(p => p.id === id);
    return { p1: at(p1.id), p2: at(p2.id), group: groups.find(g => g.id === group.id) };
  };
  try {
    await page.goto('/');
    await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
    const plaque = page.locator('.pipeline-group-row', { hasText: group.name });
    const mainRow = name =>
      page.locator('.pipeline-menu > .pipeline-menu-scroll .pipeline-menu-row', { hasText: name });
    await expect(plaque).toBeVisible();
    // меню устарело: воронку добавили мимо него
    await api.post('/api/pipelines', { name: uniqueName('Чужая') });

    await drag(page, mainRow(n2), plaque, { x: 40, y: 3 });
    await expect.poll(async () => (await state()).p2.sort_order < (await state()).group.sort_order).toBe(true);
    expect((await state()).p2.group_id).toBeNull();
    await expect(plaque).toContainText('0');

    await drag(page, mainRow(n1), plaque, { x: 40, y: 37 });
    await expect.poll(async () => (await state()).p1.sort_order > (await state()).group.sort_order).toBe(true);
    expect((await state()).p1.group_id).toBeNull();
  } finally {
    await api.request.fetch(`/api/pipeline-groups/${group.id}`, { method: 'DELETE' });
  }
});
