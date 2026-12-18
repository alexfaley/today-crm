// Чек-лист задачи: добавить, отметить, убрать, поправить текст, предупреждение
// при выполнении, закрытая задача без правки, ошибка 409 при правке, сетка. Теперь — в блоке задачи под строкой
// (TaskInlineBlock), окно осталось календарю.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

// список задач — страницами: в общем прогоне e2e задач сотни, своя задача находится поиском по названию
// щелчок по тексту строки раскрывает блок задачи под ней
const clickTask = async (page, task, title) => {
  await page.getByLabel('Поиск и фильтр').fill(title);
  await page.locator(`.tc-task-data[data-task-id="${task.id}"]`).getByRole('button', { name: title }).click();
  return page.locator(`.task-inline[data-block-task-id="${task.id}"]`);
};

const openTask = async (page, api, title) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Чек-лист'), stage.id);
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
  });
  await page.setViewportSize(WIDE);
  await page.goto('/tasks');
  const dialog = await clickTask(page, task, title);
  await expect(dialog).toBeVisible();
  return { dialog, task };
};

test('чек-лист в блоке задачи: пункты, отметка, крестик, правка, предупреждение при выполнении', async ({
  page,
  api,
}) => {
  const title = uniqueName('Собрать КП');
  const { dialog, task } = await openTask(page, api, title);
  const block = dialog.locator('.task-checklist');
  const rows = block.locator('.task-checklist-row:has(input[type=checkbox])');
  // пунктов нет: чек-листа в блоке нет, значок «Чек-лист» открывает строку нового пункта
  await expect(block).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Чек-лист', exact: true }).click();
  const input = block.getByRole('textbox', { name: 'Новый пункт' });
  await input.fill('Цены');
  await input.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(input).toBeFocused();
  await input.fill('Фото');
  await input.press('Enter');
  await expect(rows).toHaveCount(2);
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(dialog).toBeVisible(); // Esc закрыл только поле, блок остался
  await expect(block.locator('.task-checklist-count')).toHaveText('0/2');

  // отметка: кто и когда, зачёркнуто, «1/2», полоска 50 %
  await rows.nth(0).getByRole('checkbox').check();
  await expect(block.locator('.task-checklist-count')).toHaveText('1/2');
  await expect(rows.nth(0).locator('s')).toHaveText('Цены');
  await expect(rows.nth(0).locator('.task-checklist-who')).toHaveText(/^.+, \d\d\.\d\d$/);
  expect(await block.locator('.task-checklist-bar i').evaluate(el => el.style.width)).toBe('50%');

  // предупреждение при выполнении: «Фото» не отмечено; видно, когда берутся закрывать задачу (фокус в результате)
  await expect(dialog.locator('.task-checklist-warn')).toHaveCount(0);
  await dialog.getByRole('textbox', { name: 'Результат задачи' }).focus();
  await expect(dialog.locator('.task-checklist-warn')).toHaveText(
    'Не отмечено 1 пункт из 2. Задачу можно закрыть, пункты останутся как есть.',
  );

  // двойной щелчок: правка, Enter сохраняет
  await rows.nth(1).locator('.task-checklist-text').dblclick();
  const edit = block.getByRole('textbox', { name: 'Текст пункта' });
  await edit.fill('Фото зала');
  await edit.press('Enter');
  await expect(rows.nth(1).locator('.task-checklist-text')).toHaveText('Фото зала');
  const saved = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(saved.items.map(i => i.text)).toEqual(['Цены', 'Фото зала']);

  // крестик убирает пункт
  await rows.nth(1).hover();
  await rows.nth(1).getByRole('button', { name: 'Убрать пункт' }).click();
  await expect(rows).toHaveCount(1);
  await expect(block.locator('.task-checklist-count')).toHaveText('1/1');
  await expect(dialog.locator('.task-checklist-warn')).toHaveCount(0);

  // снова пункт без отметки и «Выполнить» с предупреждением
  await block.getByRole('button', { name: 'пункт', exact: true }).click();
  await input.fill('Скидка');
  await input.press('Enter');
  await input.press('Escape');
  await expect(dialog.locator('.task-checklist-warn')).toHaveText(
    'Не отмечено 1 пункт из 2. Задачу можно закрыть, пункты останутся как есть.',
  );
  await dialog.getByRole('button', { name: 'Выполнить' }).click();
  await expect(dialog).toHaveCount(0);

  // пункты остались как есть
  const kept = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(kept.items.map(i => !!i.done_at)).toEqual([true, false]);
});

test('закрытая задача: пункты без правки', async ({ page, api }) => {
  const title = uniqueName('Закрытая с пунктами');
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Чек-лист закрытая'), stage.id);
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
    checklist: ['Один', 'Два'],
  });
  await page.setViewportSize(WIDE);
  await page.goto(`/deals/${deal.id}`);
  await api.patch(`/api/tasks/${task.id}`, { completed: true, result: 'Готово' });
  await page.reload();
  await page.locator('.done-task', { hasText: title }).locator('.done-task-title').click();
  const dialog = page.locator('.done-task .task-inline');
  const block = dialog.locator('.task-checklist');
  await expect(block.locator('.task-checklist-row')).toHaveCount(2);
  await expect(block.getByRole('checkbox').first()).toBeDisabled();
  await expect(block.getByRole('button', { name: 'Убрать пункт' })).toHaveCount(0);
  await expect(block.getByRole('button', { name: 'пункт', exact: true })).toHaveCount(0);
  await expect(dialog.locator('.task-checklist-warn')).toHaveCount(0);
  // «Изменить задачу» у закрытой задачи: пункты тоже без правки
  await dialog.getByRole('button', { name: 'Изменить задачу' }).click();
  const form = page.getByRole('dialog', { name: 'Изменить задачу' }).locator('.task-checklist');
  await expect(form.locator('.task-checklist-row')).toHaveCount(2);
  await expect(form.getByRole('checkbox').first()).toBeDisabled();
  await expect(form.getByRole('button', { name: 'Убрать пункт' })).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'пункт', exact: true })).toHaveCount(0);
});

test('сетка блока задачи в «Задачах»: флажки по левому краю содержимого, крестики по правому краю «Выполнить»', async ({
  page,
  api,
}) => {
  const title = uniqueName('Сетка');
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Чек-лист сетка'), stage.id);
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: new Date(Date.now() + 86400000).toISOString(),
    checklist: ['Раз', 'Два'],
  });
  const first = (await api.get(`/api/tasks/${task.id}/checklist`)).items[0];
  await api.patch(`/api/tasks/${task.id}/checklist/${first.id}`, { done: true });
  await page.setViewportSize(WIDE);
  await page.goto('/tasks');
  const dialog = await clickTask(page, task, title);
  const block = dialog.locator('.task-checklist');
  await expect(block.locator('.task-checklist-row')).toHaveCount(3); // два пункта и «+ пункт»
  const grid = await dialog.evaluate(d => {
    const box = el => el.getBoundingClientRect();
    const glyph = el => box(el.querySelector('svg'));
    const exec = d.querySelector('.task-inline-result .btn-primary');
    return {
      contentL: box(d.querySelector('.task-inline-result .field')).left,
      boxL: [...d.querySelectorAll('.task-checklist-row input')].map(e => box(e).left),
      plusL: box(d.querySelector('.task-checklist-plus')).left,
      headIconL: glyph(d.querySelector('.task-checklist-head')).left,
      execR: box(exec).right,
      xR: [...d.querySelectorAll('.task-checklist-x')].map(e => glyph(e).right),
      countR: box(d.querySelector('.task-checklist-count')).right,
      barR: box(d.querySelector('.task-checklist-bar')).right,
      textL: [...d.querySelectorAll('.task-checklist-text, .task-checklist-addlink')].map(e => box(e).left),
    };
  });
  const near = (a, b) => expect(Math.abs(a - b), `${a} и ${b}`).toBeLessThanOrEqual(1);
  for (const left of [...grid.boxL, grid.plusL, grid.headIconL]) near(left, grid.contentL);
  for (const right of [...grid.xR, grid.countR, grid.barR]) near(right, grid.execR);
  for (const left of grid.textL) near(left, grid.textL[0]);
});

test('ответ 409 при правке: окно показывает ошибку и перечитывает пункты', async ({ page, api }) => {
  const title = uniqueName('Конфликт');
  const { task } = await openTask(page, api, title);
  await api.post(`/api/tasks/${task.id}/checklist`, { text: 'Раз' });
  await page.reload();
  const block = (await clickTask(page, task, title)).locator('.task-checklist');
  await expect(block.locator('.task-checklist-row:has(input[type=checkbox])')).toHaveCount(1);
  await page.route(`**/api/tasks/${task.id}/checklist/*`, route =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Задача выполнена"}' })
      : route.fallback(),
  );
  let reads = 0;
  page.on('request', r => {
    if (r.method() === 'GET' && r.url().endsWith(`/api/tasks/${task.id}/checklist`)) reads++;
  });
  await block.getByRole('checkbox').click();
  await expect(block.getByRole('alert')).toHaveText('Задача выполнена');
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(block.getByRole('checkbox')).not.toBeChecked();
});

test('правка пункта дважды подряд: первая заканчивается Enter, вторая уходом фокуса', async ({ page, api }) => {
  const title = uniqueName('Две правки');
  const { task } = await openTask(page, api, title);
  await api.post(`/api/tasks/${task.id}/checklist`, { text: 'Раз' });
  await page.reload();
  const inline = await clickTask(page, task, title);
  const block = inline.locator('.task-checklist');
  const text = block.locator('.task-checklist-row .task-checklist-text');
  await text.dblclick();
  const edit = block.getByRole('textbox', { name: 'Текст пункта' });
  await edit.fill('Первая правка');
  await edit.press('Enter');
  await expect(text).toHaveText('Первая правка');
  await text.dblclick();
  await edit.fill('Вторая правка');
  await inline.locator('.task-inline-label').click(); // уход фокуса
  await expect(text).toHaveText('Вторая правка');
  const saved = await api.get(`/api/tasks/${task.id}/checklist`);
  expect(saved.items.map(i => i.text)).toEqual(['Вторая правка']);
});
