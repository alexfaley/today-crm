// Задача раскрывается блоком под строкой вместо окна Счётчик пунктов «2/5» в строке задачи.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

const day = (offset, hours = 12) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  d.setHours(hours, 0, 0, 0);
  return d;
};
const dealTasks = async (api, id) => (await api.deal(id)).tasks;

// сделка с тремя будущими задачами: 5 пунктов (2 отмечены), 3 пункта (1 отмечен), пинг без текста
async function dealWithTasks(api) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Блок задачи'), stage.id);
  const make = async (title, extra, done) => {
    const task = await api.post('/api/tasks', { title, deal_id: deal.id, due_at: day(2).toISOString(), ...extra });
    const { items } = await api.get(`/api/tasks/${task.id}/checklist`);
    for (const item of items.slice(0, done))
      await api.patch(`/api/tasks/${task.id}/checklist/${item.id}`, { done: true });
    return task;
  };
  const talk = await make(
    'Обсудить условия',
    {
      checklist: [
        'Уточнить бюджет',
        'Выяснить, кто принимает решение',
        'Назвать сроки запуска',
        'Договориться о следующем звонке',
        'Записать итоги в сделку',
      ],
    },
    2,
  );
  const dates = await make('Уточнить сроки', { checklist: ['Раз', 'Два', 'Три'] }, 1);
  const ping = await make('', { task_type: 'пинг' }, 0);
  return { deal, talk, dates, ping };
}
// правый край значка «×» в строке и правый край рамки блока
const closeEdge = (close, block) =>
  Promise.all([
    close.evaluate(el => el.querySelector('svg').getBoundingClientRect().right),
    block.evaluate(el => el.getBoundingClientRect().right),
  ]);
const row = (page, text) => page.locator('.deal-open-tasks .open-task', { hasText: text });

test('лента сделки: блок под строкой, одна раскрытая, «×» без сохранения, счётчики, сетка', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { deal, talk, ping } = await dealWithTasks(api);
  await page.goto(`/deals/${deal.id}`);
  const talkRow = row(page, 'Обсудить условия'),
    datesRow = row(page, 'Уточнить сроки'),
    pingRow = page.locator('.deal-open-tasks .open-task').filter({ hasNotText: /Обсудить|Уточнить/ });

  // счётчик пунктов у свёрнутых задач; у пинга без пунктов — ничего, и без висячего «—»
  await expect(talkRow.locator('.task-badge')).toHaveText('2/5');
  await expect(datesRow.locator('.task-badge')).toHaveText('1/3');
  await expect(pingRow.locator('.task-badge')).toHaveCount(0);
  await expect(pingRow.locator('.open-task-text')).not.toContainText('—');

  // щелчок по тексту раскрывает блок; флажок «важная» и «Выполнить» строки уходят, в строке «×»
  await talkRow.locator('.open-task-text').click();
  const block = talkRow.locator('.task-inline');
  await expect(block).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(talkRow.locator('.open-task-star')).toHaveCount(0);
  await expect(talkRow.locator('.open-task-done')).toHaveCount(0);
  const close = talkRow.getByRole('button', { name: 'Свернуть' });
  await expect(close).toHaveAttribute('data-tip', 'Свернуть без сохранения');
  await expect(talkRow.locator('.task-badge')).toHaveText('2/5');
  await expect(block.locator('.task-checklist-row:has(input[type=checkbox])')).toHaveCount(5);
  // значки — с подписью и подсказкой
  for (const name of ['Чек-лист', 'Важная задача', 'Изменить задачу', 'Удалить задачу'])
    await expect(block.getByRole('button', { name, exact: true })).toHaveAttribute('data-tip', name);
  for (const name of ['Завтра', 'Через неделю', 'Через месяц'])
    await expect(block.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(block.locator('.task-inline-foot')).toContainText('Перенести:');
  await expect(block.locator('.task-inline-foot')).toContainText('Дата');

  // сетка блока, лента на 1280
  const g = await block.evaluate(ix => {
    const R = e => e.getBoundingClientRect();
    const q = s => [...ix.querySelectorAll(s)];
    const glyph = e => R(e.querySelector('svg'));
    const r = R(ix),
      line = ix.closest('.open-task');
    return {
      blockL: r.left,
      blockR: r.right,
      innerL: r.left + 1 + 12,
      innerR: r.right - 1 - 12,
      boxL: q('.task-checklist-row input[type=checkbox], .task-checklist-plus').map(e => R(e).left),
      fieldL: R(ix.querySelector('.task-inline-result .field')).left,
      lblL: R(ix.querySelector('.task-inline-label')).left,
      countR: R(ix.querySelector('.task-checklist-count')).right,
      barR: R(ix.querySelector('.task-checklist-bar')).right,
      doneR: R(ix.querySelector('.task-inline-result .btn-primary')).right,
      lastIconGlyphR: glyph(q('.task-inline-foot .btn-icon').at(-1)).right,
      itemXGlyphR: q('.task-checklist-x').map(e => glyph(e).right),
      closeGlyphR: glyph(line.querySelector('.task-inline-close')).right,
      chipH: q('.task-inline-foot .btn-sm:not(.btn-icon)').map(e => R(e).height),
      iconH: q('.task-inline-foot .btn-icon').map(e => R(e).height),
    };
  });
  const near = (a, b, what) => expect(Math.abs(a - b), `${what}: ${a} и ${b}`).toBeLessThanOrEqual(0.5);
  near(g.blockL, 610, 'левый край блока');
  near(g.blockR, 1247, 'правый край блока');
  for (const left of [...g.boxL, g.fieldL, g.lblL]) near(left, g.innerL, 'левый край содержимого');
  for (const right of [g.countR, g.barR, g.doneR, g.lastIconGlyphR, ...g.itemXGlyphR])
    near(right, g.innerR, 'правый край содержимого');
  near(g.closeGlyphR, g.blockR, '«×» по правому краю блока');
  expect(g.chipH.length).toBe(4);
  for (const h of [...g.chipH, ...g.iconH]) near(h, 28, 'высота кнопок');

  // открыли другую — первая свернулась
  await datesRow.locator('.open-task-text').click();
  await expect(datesRow.locator('.task-inline')).toBeVisible();
  await expect(talkRow.locator('.task-inline')).toHaveCount(0);
  await expect(talkRow.locator('.open-task-done')).toBeVisible();

  // «×» сворачивает и не сохраняет результат и открытую правку пункта
  const datesBlock = datesRow.locator('.task-inline');
  await datesBlock.getByRole('textbox', { name: /Результат задачи/ }).fill('не сохранять');
  await datesBlock.locator('.task-checklist-text').first().dblclick();
  await datesBlock.getByRole('textbox', { name: 'Текст пункта' }).fill('Правка не сохраняется');
  await datesRow.getByRole('button', { name: 'Свернуть' }).click();
  await expect(datesRow.locator('.task-inline')).toHaveCount(0);
  await datesRow.locator('.open-task-text').click();
  await expect(datesBlock.getByRole('textbox', { name: /Результат задачи/ })).toHaveValue('');
  const dates = (await dealTasks(api, deal.id)).find(t => t.title === 'Уточнить сроки');
  expect(dates.completed_at).toBeFalsy();
  expect((await api.get(`/api/tasks/${dates.id}/checklist`)).items.map(i => i.text)).toEqual(['Раз', 'Два', 'Три']);

  // значок «Чек-лист» у задачи без пунктов открывает строку нового пункта
  await pingRow.locator('.open-task-text').click();
  const pingBlock = pingRow.locator('.task-inline');
  await expect(pingBlock).toBeVisible();
  await expect(pingBlock.locator('.task-checklist-row')).toHaveCount(0);
  await pingBlock.getByRole('button', { name: 'Чек-лист', exact: true }).click();
  const fresh = pingBlock.getByRole('textbox', { name: 'Новый пункт' });
  await expect(fresh).toBeFocused();
  await fresh.fill('Первый пункт');
  await fresh.press('Enter');
  await expect(pingRow.locator('.task-badge')).toHaveText('0/1');
  expect((await api.get(`/api/tasks/${ping.id}/checklist`)).items.map(i => i.text)).toEqual(['Первый пункт']);

  // отметка последних пунктов: «5/5» в строке без перезагрузки
  await talkRow.locator('.open-task-text').click();
  const boxes = block.locator('.task-checklist-row input[type=checkbox]');
  for (const index of [2, 3, 4]) await boxes.nth(index).check();
  await expect(talkRow.locator('.task-badge')).toHaveText('5/5');
  await expect(talkRow.locator('.task-badge')).toHaveClass(/is-all/);

  // «Выполнить» с результатом закрывает задачу
  await block.getByRole('textbox', { name: /Результат задачи/ }).fill('Договорились');
  await block.getByRole('button', { name: 'Выполнить', exact: true }).click();
  await expect
    .poll(async () => {
      const task = (await dealTasks(api, deal.id)).find(t => t.id === talk.id);
      return [!!task.completed_at, task.completion_result];
    })
    .toEqual([true, 'Договорились']);
  await expect(page.locator('.deal-open-tasks .open-task', { hasText: 'Обсудить условия' })).toHaveCount(0);
});

test('лента: «Завтра» переносит срок, «Удалить задачу» удаляет, «Важная задача» отмечает', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const { deal, dates, ping } = await dealWithTasks(api);
  await page.goto(`/deals/${deal.id}`);
  const datesRow = row(page, 'Уточнить сроки');
  await datesRow.locator('.open-task-text').click();
  const block = datesRow.locator('.task-inline');
  await block.getByRole('button', { name: 'Важная задача', exact: true }).click();
  await expect.poll(async () => !!(await dealTasks(api, deal.id)).find(t => t.id === dates.id).important).toBe(true);
  await expect(block.getByRole('button', { name: 'Важная задача', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await block.getByRole('button', { name: 'Завтра', exact: true }).click();
  const tomorrow = day(1, 10);
  await expect
    .poll(async () => {
      const task = (await dealTasks(api, deal.id)).find(t => t.id === dates.id);
      return page.evaluate(iso => {
        const due = new Date(iso);
        return [due.getDate(), due.getHours(), due.getMinutes()];
      }, task.due_at);
    })
    .toEqual([tomorrow.getDate(), 10, 0]);

  const pingRow = page.locator('.deal-open-tasks .open-task').filter({ hasNotText: /Обсудить|Уточнить/ });
  await pingRow.locator('.open-task-text').click();
  await pingRow.locator('.task-inline').getByRole('button', { name: 'Удалить задачу', exact: true }).click();
  await expect.poll(async () => (await dealTasks(api, deal.id)).some(t => t.id === ping.id)).toBe(false);
  await expect(page.locator('.undo-toast')).toBeVisible();
});

test('«Задачи»: тот же блок под строкой и счётчик; в календаре — окно', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const title = uniqueName('Список блок');
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Список'), stage.id);
  const task = await api.post('/api/tasks', {
    title,
    deal_id: deal.id,
    due_at: day(2).toISOString(),
    checklist: ['Раз', 'Два', 'Три'],
  });
  const [first] = (await api.get(`/api/tasks/${task.id}/checklist`)).items;
  await api.patch(`/api/tasks/${task.id}/checklist/${first.id}`, { done: true });
  await page.goto('/tasks');
  await page.getByLabel('Поиск и фильтр').fill(title);
  const line = page.locator(`.tc-task-data[data-task-id="${task.id}"]`);
  await expect(line.locator('.task-badge')).toHaveText('1/3');
  await line.getByRole('button', { name: title }).click();
  const block = page.locator(`.task-inline[data-block-task-id="${task.id}"]`);
  await expect(block).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(block.locator('.task-checklist-row:has(input[type=checkbox])')).toHaveCount(3);
  await block.locator('.task-checklist-row input[type=checkbox]').nth(1).check();
  await expect(line.locator('.task-badge')).toHaveText('2/3');
  // «×» в правом конце строки вместо значков быстрых действий, значок кончается на правом краю рамки блока
  const close = line.getByRole('button', { name: 'Свернуть' });
  await expect(close).toHaveAttribute('data-tip', 'Свернуть без сохранения');
  await expect(line.getByRole('button', { name: 'Перенести' })).toHaveCount(0);
  const [glyphR, blockR] = await closeEdge(close, block);
  expect(Math.abs(glyphR - blockR), `«×» ${glyphR}, блок ${blockR}`).toBeLessThanOrEqual(0.5);
  await close.click();
  await expect(block).toHaveCount(0);
  await expect(line.getByRole('button', { name: 'Перенести' })).toBeVisible();
  // второй щелчок по строке тоже сворачивает
  await line.getByRole('button', { name: title }).click();
  await expect(block).toBeVisible();
  await line.getByRole('button', { name: title }).click();
  await expect(block).toHaveCount(0);

  // линия задач: «×» на открытой карточке
  await page.getByRole('button', { name: 'Линия задач' }).click();
  const card = page.locator(`.task-board-card[data-task-id="${task.id}"]`);
  await expect(card.locator('.task-badge')).toHaveText('2/3');
  await card.click();
  await expect(block).toBeVisible();
  await card.getByRole('button', { name: 'Свернуть' }).click();
  await expect(block).toHaveCount(0);
  await page.getByRole('button', { name: 'Список задач' }).click();

  // календарь: клетки узкие, там окно
  const calendarTitle = uniqueName('Календарь окно');
  await api.post('/api/tasks', { title: calendarTitle, deal_id: deal.id, due_at: day(0).toISOString() });
  await page.getByRole('button', { name: 'Календарь задач' }).click();
  await page.locator('.task-periods').getByRole('button', { name: 'День' }).click();
  await page.getByLabel('Поиск и фильтр').fill(calendarTitle);
  await page.locator('.tc-calendar-event', { hasText: calendarTitle }).first().click();
  await expect(page.getByRole('dialog', { name: /Завершить задачу|Результат задачи/ })).toBeVisible();
  await expect(page.locator('.task-inline')).toHaveCount(0);
});

test('карточка контакта: блок под «Предстоящими задачами», счётчик, «×», перенос', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const contact = await api.post('/api/contacts', { name: uniqueName('Контакт блок') });
  const task = await api.post('/api/tasks', {
    title: 'Позвонить контакту',
    contact_id: contact.id,
    due_at: day(3).toISOString(),
    checklist: ['Раз', 'Два', 'Три'],
  });
  const [first] = (await api.get(`/api/tasks/${task.id}/checklist`)).items;
  await api.patch(`/api/tasks/${task.id}/checklist/${first.id}`, { done: true });
  await page.goto(`/contacts/${contact.id}`);
  const strip = page.locator('.deal-upcoming-tasks');
  const line = strip.locator('.task-toggle', { hasText: 'Позвонить контакту' });
  await expect(line.locator('.task-badge')).toHaveText('1/3');
  const card = line.getByRole('button', { name: /Позвонить контакту/ });
  await card.click();
  const block = strip.locator('.task-inline');
  await expect(block).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(block.getByRole('button', { name: 'Удалить задачу', exact: true })).toBeVisible();
  // «×» в правом конце строки: значок кончается на правом краю рамки блока
  const close = line.getByRole('button', { name: 'Свернуть' });
  await expect(close).toHaveAttribute('data-tip', 'Свернуть без сохранения');
  const [glyphR, blockR] = await closeEdge(close, block);
  expect(Math.abs(glyphR - blockR), `«×» ${glyphR}, блок ${blockR}`).toBeLessThanOrEqual(0.5);
  await close.click();
  await expect(block).toHaveCount(0);
  // второй щелчок по строке сворачивает
  await card.click();
  await expect(block).toBeVisible();
  await card.click();
  await expect(block).toHaveCount(0);
  // «Перенести → Завтра»
  await card.click();
  await block.getByRole('button', { name: 'Завтра', exact: true }).click();
  const tomorrow = day(1, 10);
  await expect
    .poll(async () => {
      const due = (await api.get(`/api/contacts/${contact.id}`)).tasks.find(t => t.id === task.id).due_at;
      return page.evaluate(iso => {
        const d = new Date(iso);
        return [d.getDate(), d.getHours(), d.getMinutes()];
      }, due);
    })
    .toEqual([tomorrow.getDate(), 10, 0]);
  await expect(block).toHaveCount(0);
});

test('выполненная задача в ленте: блок без правки, результат и «Вернуть в работу»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Выполненная блок'), stage.id);
  const task = await api.post('/api/tasks', {
    title: 'Сделанная с пунктами',
    deal_id: deal.id,
    due_at: day(-1).toISOString(),
    checklist: ['Один', 'Два'],
  });
  await api.patch(`/api/tasks/${task.id}`, { completed: true, result: 'Созвонились' });
  await page.goto(`/deals/${deal.id}`);
  const done = page.locator('.done-task', { hasText: 'Сделанная с пунктами' });
  await expect(done.locator('.task-badge')).toHaveText('0/2');
  await done.locator('.done-task-title').click();
  const block = done.locator('.task-inline');
  await expect(block).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(block).toContainText('Созвонились');
  await expect(block.getByRole('checkbox').first()).toBeDisabled();
  await expect(block.getByRole('button', { name: 'Убрать пункт' })).toHaveCount(0);
  await expect(block.getByRole('button', { name: 'Завтра', exact: true })).toHaveCount(0);
  await block.getByRole('button', { name: 'Вернуть в работу' }).click();
  await expect.poll(async () => !!(await dealTasks(api, deal.id)).find(t => t.id === task.id).completed_at).toBe(false);
});

test.describe('телефон', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test('375 px: блок в карточке сделки и в «Моих задачах», ничего не вылезает', async ({ page, api }) => {
    const { deal } = await dealWithTasks(api);
    await page.goto(`/deals/${deal.id}`);
    const taskRow = page.locator('.phone-tasks .open-task', { hasText: 'Обсудить условия' });
    await expect(taskRow.locator('.task-badge')).toHaveText('2/5');
    await taskRow.locator('.open-task-text').click();
    const block = taskRow.locator('.task-inline');
    await expect(block).toBeVisible();
    const fits = () =>
      page.evaluate(() => {
        const ix = document.querySelector('.task-inline'),
          r = ix.getBoundingClientRect();
        const out = [...ix.querySelectorAll('*')].filter(e => {
          const b = e.getBoundingClientRect();
          return b.width && (b.right > r.right + 0.5 || b.left < r.left - 0.5);
        });
        return { page: document.documentElement.scrollWidth, right: r.right, out: out.map(e => e.className) };
      });
    expect(await fits()).toEqual({ page: 375, right: expect.any(Number), out: [] });
    expect((await fits()).right).toBeLessThanOrEqual(375);
    // поле результата и «Выполнить» — полной высоты (в полях карточки формы раскладываются столбцом)
    const heights = await block.evaluate(ix =>
      ['.task-inline-result .field', '.task-inline-result .btn'].map(
        s => ix.querySelector(s).getBoundingClientRect().height,
      ),
    );
    expect(heights).toEqual([36, 36]);

    // «Мои задачи»: касание текста раскрывает блок, название сделки ведёт в сделку
    const title = uniqueName('Телефон блок');
    await api.post('/api/tasks', { title, deal_id: deal.id, due_at: new Date(Date.now() - 3 * 36e5).toISOString() });
    // стартовый экран телефона — «Мой день», «Мои задачи» — своим адресом
    await page.goto('/tasks');
    const card = page.locator('.m-task', { hasText: title });
    await card.locator('.m-task-text').click();
    await expect(page.locator('.m-tasks .task-inline')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Свернуть' })).toBeVisible();
    await expect(page).not.toHaveURL(/\/deals\//);
    expect(await fits()).toEqual({ page: 375, right: expect.any(Number), out: [] });
    const [glyphR, blockR] = await closeEdge(
      card.getByRole('button', { name: 'Свернуть' }),
      page.locator('.m-tasks .task-inline'),
    );
    expect(Math.abs(glyphR - blockR), `«×» ${glyphR}, блок ${blockR}`).toBeLessThanOrEqual(0.5);
    await card.getByRole('button', { name: 'Свернуть' }).click();
    await expect(page.locator('.m-tasks .task-inline')).toHaveCount(0);
  });
});

// «Перенести → Дата»: день приходит раньше времени, окно срока остаётся открытым. Сохраняем один раз, когда окно
// закрылось: просроченная задача после переноса уходит из ленты в список открытых, и блок с окном пропал бы до выбора
// времени (финальная проверка). Текст из поля результата карточки переходит в блок; Esc — как «×»
test('лента: «Дата» у просроченной задачи — день, потом время; текст карточки в блоке; Esc', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Дата блок'), stage.id);
  const was = day(-1, 9);
  const task = await api.post('/api/tasks', {
    title: 'Просроченный звонок',
    deal_id: deal.id,
    due_at: was.toISOString(),
  });
  await page.goto(`/deals/${deal.id}`);
  const card = page.locator('.urgent-task', { hasText: 'Просроченный звонок' });
  const toggle = card.locator('.urgent-task-title');
  await card.getByRole('textbox', { name: /Результат задачи/ }).fill('Набрал заранее');
  await toggle.click();
  const block = card.locator('.task-inline');
  const result = block.getByRole('textbox', { name: 'Результат задачи', exact: true });
  await expect(result).toHaveValue('Набрал заранее');
  await expect(result).toBeFocused();
  await expect(block).not.toHaveAttribute('data-task-id');
  await expect(block).toHaveAttribute('data-block-task-id', String(task.id));

  // Esc — свернуть без сохранения, фокус обратно на строку
  await page.keyboard.press('Escape');
  await expect(block).toHaveCount(0);
  await expect(toggle).toBeFocused();
  expect((await dealTasks(api, deal.id)).find(t => t.id === task.id).completed_at).toBeFalsy();

  await toggle.click();
  await block.getByRole('button', { name: 'Срок задачи' }).click();
  const picker = block.getByRole('dialog', { name: 'Срок задачи' });
  await expect(picker).toBeVisible();
  const target = day(2);
  const sameMonth = target.getMonth() === was.getMonth();
  await picker
    .locator(sameMonth ? '.date-popover-day:not(.other)' : '.date-popover-day.other')
    .filter({ hasText: new RegExp(`^${target.getDate()}$`) })
    .click();
  // день выбран: окно и блок на месте, на сервере срок прежний
  await expect(picker).toBeVisible();
  await expect(block).toBeVisible();
  expect(new Date((await dealTasks(api, deal.id)).find(t => t.id === task.id).due_at).getTime()).toBe(was.getTime());
  await picker
    .locator('.due-picker-slot')
    .filter({ has: page.locator('.due-picker-time', { hasText: /^15:00$/ }) })
    .click();
  await expect
    .poll(async () => {
      const due = (await dealTasks(api, deal.id)).find(t => t.id === task.id).due_at;
      return page.evaluate(iso => {
        const d = new Date(iso);
        return [d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()];
      }, due);
    })
    .toEqual([target.getMonth(), target.getDate(), 15, 0]);
  // перенесённая задача ушла из просроченных в список открытых
  await expect(card).toHaveCount(0);
  await expect(row(page, 'Просроченный звонок')).toBeVisible();
});

// клавиатура: раскрыли — фокус в поле результата (предупреждение о пунктах — только когда берутся закрывать);
// «×» — фокус обратно на строку; Esc в правке пункта закрывает только правку. Пока пишут в форме, список задач
// у формы свёрнут: раскрытый мышью блок не сворачивается, когда мышь ушла со списка
test('лента: фокус в блоке и обратно, Esc в пункте, список у формы держится, пока блок раскрыт', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const { deal } = await dealWithTasks(api);
  await page.goto(`/deals/${deal.id}`);
  const talkRow = row(page, 'Обсудить условия');
  const toggle = talkRow.locator('.open-task-text');
  const block = talkRow.locator('.task-inline');
  await toggle.click();
  await expect(block.getByRole('textbox', { name: 'Результат задачи', exact: true })).toBeFocused();
  await expect(block.locator('.task-checklist-warn')).toHaveCount(0);
  await talkRow.getByRole('button', { name: 'Свернуть' }).click();
  await expect(block).toHaveCount(0);
  await expect(toggle).toBeFocused();

  await toggle.click();
  await block.locator('.task-checklist-text').first().dblclick();
  const edit = block.getByRole('textbox', { name: 'Текст пункта' });
  await edit.press('Escape');
  await expect(edit).toHaveCount(0);
  await expect(block).toBeVisible();
  await block.getByRole('textbox', { name: 'Результат задачи', exact: true }).press('Escape');
  await expect(block).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // форма записи занята — список в полоске; мышь над ним раскрывает, блок держит список раскрытым
  await page.locator('.deal-compose-line-text').click();
  await page.getByRole('textbox', { name: 'Написать примечание' }).fill('пишу');
  const box = page.locator('.deal-open-tasks-box');
  await expect(box).toHaveClass(/is-folded/);
  await box.hover();
  await expect(box).not.toHaveClass(/is-folded/);
  await toggle.click();
  await expect(block).toBeVisible();
  await page.mouse.move(5, 5);
  await expect(box).not.toHaveClass(/is-folded/);
  await expect(block).toBeVisible();
  // блок свернули, мышь не над списком — список снова в полоске
  await page.keyboard.press('Escape');
  await expect(block).toHaveCount(0);
  await expect(box).toHaveClass(/is-folded/);
});
