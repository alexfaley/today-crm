// Быстрое окно сделки справа внизу щелчок по
// счётчику задач на доске и в списке сделок, «Панель сделки» в списке задач. Размер постоянный; контакт, этап и связь,
// состояние, задачи одной строкой с быстрыми действиями, подсказки результата, новая задача. Экран под окном на месте.
import { test, expect, uniqueName, uniquePhone } from './fixtures.js';
import { card, WIDE } from './board.js';

// сроки «Завтра, 10:00» считает браузер по своему поясу: в CI — UTC, у команды — Москва; закрепляем Москву
test.use({ timezoneId: 'Europe/Moscow' });
const moscowHour = iso =>
  Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', hour12: false }).format(
      new Date(iso),
    ),
  );

const HOUR = 36e5;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();

test('доска: счётчик открывает панель, «Пинганул» ставит следующий пинг, перенос, этап, новая задача', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Панель');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: '', task_type: 'пинг', deal_id: deal.id, due_at: at(-5) });
  await api.post('/api/tasks', { title: 'Отправить КП', task_type: 'КП', deal_id: deal.id, due_at: at(3) });
  await page.goto('/deals');
  const url = page.url();
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await expect(panel).toBeVisible();
  expect(page.url()).toBe(url);
  await panel.getByRole('button', { name: /^Все/ }).click();
  await expect(panel.locator('.dqp-task')).toHaveCount(2);
  await expect(panel.getByRole('status')).toContainText('1 просрочена');

  // «Пинганул»: пинг закрыт с результатом «Написал», следующий — в будущем
  await panel.getByRole('button', { name: /Пинганул/ }).click();
  await expect.poll(async () => (await api.deal(deal.id)).tasks.filter(t => t.task_type === 'пинг').length).toBe(2);
  const pings = (await api.deal(deal.id)).tasks.filter(t => t.task_type === 'пинг');
  expect(pings.find(t => t.completed_at)?.completion_result).toBe('Написал');
  expect(Date.parse(pings.find(t => !t.completed_at).due_at)).toBeGreaterThan(Date.now() + 12 * HOUR);

  // перенос КП на завтра, 10:00
  const kp = panel.locator('.dqp-task', { hasText: 'Отправить КП' });
  await kp.getByRole('button', { name: 'Перенести', exact: true }).click();
  await panel.getByRole('menuitem', { name: 'Завтра, 10:00' }).click();
  await expect
    .poll(async () => moscowHour((await api.deal(deal.id)).tasks.find(t => t.title === 'Отправить КП').due_at))
    .toBe(10);

  // этап
  await panel.getByRole('button', { name: /Этап сделки/ }).click();
  await page.getByRole('option', { name: stages[1].name }).click();
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(stages[1].id);

  // новая задача строкой внизу
  await panel.getByRole('textbox', { name: 'Новая задача' }).fill('Позвонить после встречи');
  await panel.getByRole('button', { name: 'Поставить', exact: true }).click();
  await expect(panel).toContainText('Позвонить после встречи');

  // ✓ у задачи: поле результата под строкой, курсор в нём
  const fresh = panel.locator('.dqp-task', { hasText: 'Позвонить после встречи' });
  await fresh.getByRole('button', { name: 'Выполнить' }).click();
  await expect(fresh.getByRole('textbox')).toBeFocused();
  await fresh.getByRole('textbox').fill('Перезвонил, ждёт счёт');
  await fresh.getByRole('button', { name: 'Готово' }).click();
  await expect(panel).not.toContainText('Позвонить после встречи');

  // ✕ закрывает
  await panel.getByRole('button', { name: 'Закрыть панель' }).click();
  await expect(panel).toBeHidden();
});

test('список сделок: счётчики в колонке названия открывают панель', async ({ page, api }) => {
  const stages = await api.stages();
  const name = uniqueName('Список');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Созвон', deal_id: deal.id, due_at: at(-2) });
  await page.goto('/deals');
  await page.getByRole('button', { name: 'Список сделок' }).click();
  const row = page.locator('.deal-list-name-cell', { hasText: name });
  await row.getByRole('button', { name: /^Задачи сделки/ }).click();
  await expect(page.getByRole('dialog', { name: `Панель сделки ${name}` })).toContainText('Созвон');
});

test('список задач: выполнить с результатом и «Панель сделки» из строки', async ({ page, api }) => {
  const stages = await api.stages();
  const name = uniqueName('Задачи');
  const deal = await api.createDeal(name, stages[0].id);
  const title = uniqueName('Перезвонить');
  await api.post('/api/tasks', { title, deal_id: deal.id, due_at: at(-1) });
  await page.goto('/tasks');
  // список задач приходит по 100: за прогон всего набора соседние тесты добавляют больше сотни просроченных задач,
  // и своя может оказаться во второй сотне — сужаем список поиском, как человек
  await page.getByLabel('Поиск и фильтр').fill(title);
  await page.keyboard.press('Escape');
  const row = page.locator('.tc-task-data', { hasText: title });
  await row.getByRole('button', { name: 'Панель сделки' }).click();
  const quick = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await expect(quick).toBeVisible();
  // панель лежит поверх строки задачи вверху списка — закрываем, как человек, и выполняем задачу
  await quick.getByRole('button', { name: 'Закрыть панель' }).click();
  await expect(quick).toBeHidden();
  await row.getByRole('button', { name: 'Выполнить' }).click();
  await row.getByRole('textbox').fill('Договорились на среду');
  await row.getByRole('button', { name: 'Готово' }).click();
  await expect
    .poll(async () => (await api.deal(deal.id)).tasks.find(t => t.title === title).completion_result)
    .toBe('Договорились на среду');
});

// «если кликнул по просроченному счётчику — просроченные задачи, по зелёному — ещё не выполненные»;
// Вкладки вернулись, высота окна от них не меняется; «самая старая — N дней» показывает эту задачу
test('счётчики открывают свою вкладку; «самая старая» показывает задачу; высота не меняется', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Счётчики');
  const deal = await api.createDeal(name, stages[0].id);
  for (let i = 0; i < 9; i++)
    await api.post('/api/tasks', { title: `Старая задача ${i}`, deal_id: deal.id, due_at: at(-30 - i) });
  await api.post('/api/tasks', { title: 'Будущая задача', deal_id: deal.id, due_at: at(30) });
  await page.goto('/deals');
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  const tasks = panel.locator('.dqp-tasks');
  await card(page, name)
    .getByRole('button', { name: /Просрочено/ })
    .click();
  await expect(panel.getByRole('button', { name: /^Просроченные/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.dqp-task')).toHaveCount(9);
  await expect(panel.locator('.dqp-task').first()).toContainText('Старая задача 8');
  await expect(tasks).not.toContainText('Будущая задача');
  const height = (await panel.boundingBox()).height;
  await card(page, name)
    .getByRole('button', { name: /В срок/ })
    .click();
  await expect(panel.getByRole('button', { name: /^Предстоящие/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(tasks).toContainText('Будущая задача');
  await expect(tasks).not.toContainText('Старая задача');
  expect((await panel.boundingBox()).height).toBe(height);
  await panel.getByRole('button', { name: /^самая старая/ }).click();
  await expect(panel.getByRole('button', { name: /^Просроченные/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.dqp-task.is-spot')).toContainText('Старая задача 8');
  await expect(panel.locator('.dqp-task.is-spot')).toBeInViewport();
});

// «универсальный размер, чтобы менеджер привык и всегда знал, куда смотреть»
test('один размер для сделки без задач и с завалом; пустая сделка — следующий шаг одним щелчком', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const busy = uniqueName('Завал');
  const empty = uniqueName('Пусто');
  const contactName = uniqueName('Петров Иван');
  const contact = await api.post('/api/contacts', { name: contactName });
  const full = await api.createDeal(busy, stages[0].id);
  for (let i = 0; i < 12; i++)
    await api.post('/api/tasks', { title: `Дело ${i}`, deal_id: full.id, due_at: at(-i - 1) });
  const bare = await api.createDeal(empty, stages[0].id, { contact_id: contact.id });
  await page.goto('/deals');
  await card(page, busy)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const first = page.getByRole('dialog', { name: `Панель сделки ${busy}` });
  await expect(first.locator('.dqp-task')).toHaveCount(12);
  const big = await first.boundingBox();
  await card(page, empty)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${empty}` });
  await expect(panel.getByRole('status')).toContainText('Задач нет');
  const small = await panel.boundingBox();
  expect([small.width, small.height]).toEqual([big.width, big.height]);
  await panel.getByRole('button', { name: 'Связаться завтра' }).click();
  await expect.poll(async () => (await api.deal(bare.id)).tasks.length).toBe(1);
  const task = (await api.deal(bare.id)).tasks[0];
  expect(task.task_type).toBe('Связаться');
  expect(task.title).toBe(contactName);
  expect(moscowHour(task.due_at)).toBe(10);
  await expect(panel.getByRole('status')).toContainText('Всё по плану');
  expect((await panel.boundingBox()).height).toBe(big.height);
});

// щелчок по дате — смена срока
test('дата задачи — кнопка переноса', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Дата');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Созвон по счёту', deal_id: deal.id, due_at: at(-48) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await panel.getByRole('button', { name: /^Срок: / }).click();
  await panel.getByRole('menuitem', { name: 'Понедельник, 10:00' }).click();
  await expect
    .poll(async () => new Date((await api.deal(deal.id)).tasks[0].due_at).getTime())
    .toBeGreaterThan(Date.now());
});

// строка основного контакта, «+2» — выбор контакта для связи, имя — карточка в окне
test('контакт: выбор из контактов сделки меняет кнопки связи, имя открывает карточку', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Контакты');
  const ivanovName = uniqueName('Иванов'),
    petrovaName = uniqueName('Петрова'),
    otherName = uniqueName('Другая');
  const [ivanovPhone, petrovaPhone] = [uniquePhone(), uniquePhone()];
  const ivanov = await api.post('/api/contacts', {
    name: ivanovName,
    position: 'директор по закупкам',
    phone: ivanovPhone.input,
  });
  const petrova = await api.post('/api/contacts', { name: petrovaName, phone: petrovaPhone.input });
  const deal = await api.createDeal(name, stages[0].id, { contact_id: ivanov.id });
  await api.post(`/api/deals/${deal.id}/contacts`, { contact_id: petrova.id });
  await api.createDeal(otherName, stages[0].id, { contact_id: ivanov.id });
  await api.post('/api/tasks', { title: 'Созвон', deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await expect(panel.locator('.dqp-who')).toContainText(ivanovName);
  await expect(panel.locator('.dqp-who')).toContainText('директор по закупкам');
  await expect(panel.getByRole('link', { name: 'Позвонить' })).toHaveAttribute('href', `tel:${ivanovPhone.tel}`);
  await panel.getByRole('button', { name: 'Контакты сделки: ещё 1' }).click();
  await panel.getByRole('menuitemradio', { name: new RegExp(petrovaName) }).click();
  await expect(panel.locator('.dqp-who')).toContainText(petrovaName);
  await expect(panel.getByRole('link', { name: 'Позвонить' })).toHaveAttribute('href', `tel:${petrovaPhone.tel}`);
  expect((await api.deal(deal.id)).contact_id).toBe(ivanov.id);

  await panel.getByRole('button', { name: 'Контакты сделки: ещё 1' }).click();
  await panel.getByRole('menuitemradio', { name: new RegExp(ivanovName) }).click();
  await panel.locator('.dqp-who-name').click();
  const contactCard = panel.getByRole('dialog', { name: `Контакт ${ivanovName}` });
  await expect(contactCard).toContainText(ivanovPhone.shown);
  await expect(contactCard).toContainText(otherName);
  await page.keyboard.press('Escape');
  await expect(contactCard).toBeHidden();
  await expect(panel).toBeVisible();
  await panel.locator('.dqp-who-name').click();
  await contactCard.getByRole('button', { name: otherName }).click();
  await expect(page.getByRole('dialog', { name: `Панель сделки ${otherName}` })).toBeVisible();
});

// частые ответы менеджера — серым в поле; → принимает, ↑ ↓ перебирают, Esc убирает, Enter —
// набранное; не больше трёх
test('подсказки результата: серый ответ в поле, клавиши, не больше трёх', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Подсказки');
  const deal = await api.createDeal(name, stages[0].id);
  const type = 'обучение';
  const tag = uniqueName('');
  const [often, second, third, late] = ['Отправил прайс', 'Ответа нет', 'Отказ по цене', 'Перенесли'].map(
    text => `${text}${tag}`,
  );
  // четвёртый встречался столько же, сколько третий, но раньше — в подсказки не попадает (их не больше трёх)
  const answers = [late, late, ...Array(4).fill(often), ...Array(3).fill(second), third, third, 'Один раз'];
  for (const result of answers) {
    const task = await api.post('/api/tasks', { title: 'x', task_type: type, deal_id: deal.id, due_at: at(-1) });
    await api.patch(`/api/tasks/${task.id}`, { completed: true, result });
  }
  await api.post('/api/tasks', { title: 'Письмо директору', task_type: type, deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await panel.getByRole('button', { name: 'Выполнить' }).click();
  const field = panel.getByRole('textbox', { name: /^Результат задачи/ });
  await expect(field).toBeFocused();
  const hints = panel.getByRole('group', { name: 'Частые ответы' }).getByRole('button');
  await expect(hints).toHaveCount(3);
  await expect(panel.locator('.qt-ghost')).toContainText(often);
  await expect(hints).toHaveText([often, second, third]);
  await field.press('ArrowDown');
  await expect(panel.locator('.qt-ghost')).toContainText(second);
  await field.press('ArrowRight');
  await expect(field).toHaveValue(second);
  await field.fill('');
  await field.pressSequentially('Отк');
  await expect(hints).toHaveCount(1);
  await expect(panel.locator('.qt-ghost')).toContainText(third);
  await field.press('Escape');
  await expect(panel.locator('.qt-ghost')).not.toContainText(third);
  await expect(field).toBeVisible();
  await field.fill('Отказ');
  await field.press('Enter');
  await expect.poll(async () => (await api.deal(deal.id)).tasks.find(t => !t.completed_at)).toBeUndefined();
  const done = (await api.deal(deal.id)).tasks.find(t => t.title === 'Письмо директору');
  expect(done.completion_result).toBe('Отказ');
});

// длинное описание — щелчок показывает целиком; поле результата растёт, Enter — «Готово»
test('окно: длинное описание раскрывается щелчком, поле результата растёт, Enter закрывает задачу', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Длинная');
  const deal = await api.createDeal(name, stages[0].id);
  const long = 'Позвонить директору и уточнить график поставок на декабрь. '.repeat(6).trim();
  await api.post('/api/tasks', { title: long, deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  const text = panel.locator('.dqp-text');
  const short = (await text.boundingBox()).height;
  // щелчок по тексту: задача выделена, текст целиком, поле результата открыто
  await text.click();
  expect((await text.boundingBox()).height).toBeGreaterThan(short + 10);
  await expect(panel.locator('.dqp-task .qt-row.is-open')).toHaveCount(1);
  const field = panel.getByRole('textbox', { name: /^Результат задачи/ });
  await expect(field).toBeFocused();
  const one = (await field.boundingBox()).height;
  await field.fill('Первая строка');
  await field.press('Shift+Enter');
  await field.pressSequentially('вторая строка');
  expect((await field.boundingBox()).height).toBeGreaterThan(one + 5);
  await field.press('Enter');
  await expect
    .poll(async () => (await api.deal(deal.id)).tasks[0].completion_result)
    .toBe('Первая строка\nвторая строка');
});

// «не всегда попадаю мышкой» — зона щелчка шире счётчика, но зелёный и красный не путаются
test('счётчики: щелчок рядом попадает, в промежутке — в ближний', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Попадание');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Старая', deal_id: deal.id, due_at: at(-30) });
  await api.post('/api/tasks', { title: 'Будущая', deal_id: deal.id, due_at: at(30) });
  await page.goto('/deals');
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  const green = await card(page, name)
    .getByRole('button', { name: /В срок/ })
    .boundingBox();
  const red = await card(page, name)
    .getByRole('button', { name: /Просрочено/ })
    .boundingBox();
  const pressed = name => panel.getByRole('button', { name }).getAttribute('aria-pressed');
  const middle = box => box.y + box.height / 2;
  const [left, right] = green.x < red.x ? [green, red] : [red, green];
  const leftTab = left === green ? /^Предстоящие/ : /^Просроченные/;
  const rightTab = left === green ? /^Просроченные/ : /^Предстоящие/;
  // над правым счётчиком, на 6 px выше края
  await page.mouse.click(right.x + right.width / 2, right.y - 6);
  await expect.poll(() => pressed(rightTab)).toBe('true');
  // в промежутке, на 1 px от левого — левый
  await page.mouse.click(left.x + left.width + 1, middle(left));
  await expect.poll(() => pressed(leftTab)).toBe('true');
  // в промежутке, на 1 px от правого — правый
  await page.mouse.click(right.x - 1, middle(right));
  await expect.poll(() => pressed(rightTab)).toBe('true');
  // на 6 px левее левого счётчика — левый
  await page.mouse.click(left.x - 6, middle(left));
  await expect.poll(() => pressed(leftTab)).toBe('true');
});

// постановка в быстром окне — одна строка, щелчок раскрывает мини-карточку; срок — «Сегодня»,
// «Завтра», «Через неделю» и «Своя дата…» с календарём; поставленная задача сразу видна и подсвечена;
// смена этапа подсвечивает карточку на доске
test('быстрое окно: постановка раскрывается, срок из меню и календаря, новая задача на виду, этап подсвечивает карточку', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Постановка');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Старая', deal_id: deal.id, due_at: at(-48) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await panel.getByRole('button', { name: /^Просроченные/ }).click();

  // в покое — одна строка без срока и типа; щелчок раскрывает
  const text = panel.getByRole('textbox', { name: 'Новая задача' });
  await expect(panel.getByRole('button', { name: 'Срок задачи' })).toHaveCount(0);
  await text.click();
  const due = panel.getByRole('button', { name: 'Срок задачи' });
  await expect(due).toContainText('Завтра');
  await due.click();
  const menu = panel.getByRole('menu', { name: 'Срок задачи' });
  await expect(menu.getByRole('menuitemradio')).toHaveText(['Сегодня', 'Завтра', 'Через неделю']);
  await menu.getByRole('menuitem', { name: 'Своя дата…' }).click();
  const calendar = page.getByRole('dialog', { name: 'Срок задачи' });
  await expect(calendar).toBeVisible();
  await calendar.getByRole('button', { name: 'Следующий месяц' }).click();
  await calendar.locator('.date-popover-day:not(.other)', { hasText: /^15$/ }).click();
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(due).toContainText('15');
  await due.click();
  await menu.getByRole('menuitemradio', { name: 'Через неделю' }).click();
  await expect(due).toContainText(/\d+ [а-я]+, весь день/);

  // Enter ставит; окно само переходит на «Предстоящие», задача подсвечена, постановка свёрнута
  await text.fill('Отправить договор на подпись');
  await text.press('Enter');
  const row = panel.locator('.dqp-task', { hasText: 'Отправить договор на подпись' });
  await expect(row).toHaveClass(/is-fresh/);
  await expect(panel.getByRole('button', { name: /^Предстоящие/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByRole('button', { name: 'Срок задачи' })).toHaveCount(0);
  const made = (await api.deal(deal.id)).tasks.find(t => t.title === 'Отправить договор на подпись');
  expect(made.all_day).toBeTruthy();
  const days = Math.round((Date.parse(made.due_at) - Date.now()) / (24 * HOUR));
  expect(days).toBeGreaterThanOrEqual(6);
  expect(days).toBeLessThanOrEqual(8);

  // смена этапа: карточка на доске подсвечивается, как при возврате из сделки
  await panel.getByRole('button', { name: /Этап сделки/ }).click();
  await page.getByRole('option', { name: stages[1].name }).click();
  await expect(page.locator('[data-board-item]', { hasText: name })).toHaveClass(/is-returned/);
});

// подсказка в свёрнутом поле не уезжает, короткий текст в раскрытом — сверху; скрепка
// прикладывает файлы; щелчок по другой задаче сразу раскрывает её; «Своя дата…» в переносе — календарь карточки
test('быстрое окно: поле ровное, файлы к задаче, одна раскрытая задача, перенос на свою дату календарём', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Файлы');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', {
    title: 'Первая с длинным описанием, чтобы раскрытие сдвигало список',
    deal_id: deal.id,
    due_at: at(5),
  });
  await api.post('/api/tasks', { title: 'Вторая', deal_id: deal.id, due_at: at(30) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await panel.getByRole('button', { name: /^Все/ }).click();

  // свёрнутое поле — высота кнопки, текст не обрезан
  const text = panel.getByRole('textbox', { name: 'Новая задача' });
  const rest = await text.evaluate(el => ({ h: el.offsetHeight, scroll: el.scrollHeight - el.clientHeight }));
  expect(rest.h).toBeLessThanOrEqual(30);
  expect(rest.scroll).toBeLessThanOrEqual(1);
  // раскрытое: короткий текст наверху, поле не выше трёх строк
  await text.click();
  await text.pressSequentially('давав');
  const open = await text.evaluate(el => ({ h: el.offsetHeight, top: el.scrollTop }));
  expect(open.h).toBeLessThan(100);
  expect(open.top).toBe(0);

  // скрепка: файл виден плашкой, уходит вместе с задачей
  await panel.locator('.dqp-new input[type="file"]').setInputFiles({
    name: 'смета.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('смета'),
  });
  await expect(panel.locator('.dqp-files')).toContainText('смета.txt');
  await text.fill('Отправить смету');
  await text.press('Enter');
  await expect(panel.locator('.dqp-files')).toHaveCount(0);
  await expect
    .poll(
      async () => (await api.deal(deal.id)).tasks.find(t => t.title === 'Отправить смету')?.attachments?.[0]?.filename,
    )
    .toBe('смета.txt');

  // одна раскрытая задача: щелчок по второй сразу раскрывает её, первая сворачивается
  await panel.getByRole('button', { name: /^Все/ }).click();
  // задача — по своей строке: раскрытая задача показывает подсказки и прочий текст, где может встретиться имя соседки
  const task = title => panel.locator('.dqp-task').filter({ has: page.locator('.dqp-text', { hasText: title }) });
  const first = task('Первая');
  const second = task('Вторая');
  await first.locator('.dqp-text').click();
  await expect(first.locator('.qt-row.is-open')).toHaveCount(1);
  await second.locator('.dqp-text').click();
  await expect(second.locator('.qt-row.is-open')).toHaveCount(1);
  await expect(first.locator('.qt-row.is-open')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // перенос на свою дату: календарь карточки сделки, «Перенести»
  await second.getByRole('button', { name: /^Срок: / }).click();
  await panel.getByRole('menuitem', { name: 'Своя дата…' }).click();
  const calendar = page.getByRole('dialog', { name: 'Срок задачи' });
  await expect(calendar).toBeVisible();
  await calendar.getByRole('button', { name: 'Следующий месяц' }).click();
  await calendar.locator('.date-popover-day:not(.other)', { hasText: /^15$/ }).click();
  await second.getByRole('button', { name: 'Перенести', exact: true }).last().click();
  await expect
    .poll(async () => {
      const due = new Date((await api.deal(deal.id)).tasks.find(t => t.title === 'Вторая').due_at);
      return [due.getDate(), moscowHour(due.toISOString())];
    })
    .toEqual([15, 10]);
});

// окно оставалось поверх открытой карточки сделки — переход на другую страницу закрывает его
test('быстрое окно закрывается, когда открыли сделку с доски', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const name = uniqueName('Переход');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Созвон', deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await expect(panel).toBeVisible();
  await card(page, name).getByText(name).first().click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}`));
  await expect(panel).toBeHidden();
});

// «пружинку как на мобильном телефоне» — список задач у края тянется и возвращается, доска под окном
// при этом не прокручивается
test('быстрое окно: список задач пружинит у края и не листает доску', async ({ page, api, browserName }) => {
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ reducedMotion: 'no-preference' }); // при «уменьшить движение» пружинки нет — так задумано
  const stages = await api.stages();
  const name = uniqueName('Пружинка');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Одна задача', deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  const list = panel.locator('.dqp-body');
  const box = await list.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const before = await page.evaluate(() => document.scrollingElement.scrollTop);
  await page.mouse.wheel(0, -120);
  // WebKit на Linux в CI колесо мыши до списка как жест не доводит; локально WebKit сдвиг проверяет
  if (!(browserName === 'webkit' && process.env.CI)) {
    await expect
      .poll(() => list.evaluate(el => parseFloat(el.style.getPropertyValue('--pull')) || 0))
      .toBeGreaterThan(5);
    await expect.poll(() => list.evaluate(el => parseFloat(el.style.getPropertyValue('--pull')) || 0)).toBe(0);
  }
  expect(await page.evaluate(() => document.scrollingElement.scrollTop)).toBe(before);
});

// «легкую анимацию, как в Safari, там колесико крутится сверху» — потянул список вниз у верха,
// отпустил: колёсико крутится, окно заново берёт сделку с сервера
test('быстрое окно: потянуть вниз — колёсико сверху и обновление окна', async ({ page, api, browserName }) => {
  test.skip(browserName === 'webkit' && !!process.env.CI, 'WebKit на Linux в CI колесо мыши до списка не доводит');
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const stages = await api.stages();
  const name = uniqueName('Колёсико');
  const deal = await api.createDeal(name, stages[0].id);
  await api.post('/api/tasks', { title: 'Первая задача', deal_id: deal.id, due_at: at(5) });
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  await expect(panel.getByText('Первая задача')).toBeVisible();
  // задача, поставленная в другом окне, появится после обновления
  await api.post('/api/tasks', { title: 'Задача из другого окна', deal_id: deal.id, due_at: at(6) });
  const list = panel.locator('.dqp-body');
  const box = await list.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // свайп тачпада — частые события колеса, как от пальца (page.mouse.wheel шлёт их слишком редко: пружина успевает вернуться)
  await list.evaluate(
    el =>
      new Promise(done => {
        let n = 0;
        const tick = () => {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 - n * 10, bubbles: true, cancelable: true }));
          if (++n < 8) setTimeout(tick, 16);
          else done();
        };
        tick();
      }),
  );
  await expect(list).toHaveClass(/is-refreshing/);
  await expect(panel.locator('.dqp-refresh line')).toHaveCount(8);
  await expect(panel.getByText('Задача из другого окна')).toBeVisible();
  await expect(list).not.toHaveClass(/is-refreshing/);
  await expect.poll(() => list.evaluate(el => parseFloat(el.style.getPropertyValue('--pull')) || 0)).toBe(0);
});

// общее правило всплывающих окон — щелчок мимо закрывает. Счётчик другой карточки окно не закрывает,
// а подменяет в нём сделку
test('быстрое окно: щелчок мимо закрывает, счётчик другой карточки подменяет сделку', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  const first = uniqueName('Мимо');
  const second = uniqueName('Мимо');
  for (const name of [first, second]) {
    const deal = await api.createDeal(name, stages[0].id);
    await api.post('/api/tasks', { title: 'Созвон', deal_id: deal.id, due_at: at(5) });
  }
  await page.goto('/deals');
  const counter = name =>
    card(page, name)
      .getByRole('button', { name: /^Задачи сделки/ })
      .first();
  await counter(first).click();
  await expect(page.getByRole('dialog', { name: `Панель сделки ${first}` })).toBeVisible();
  await counter(second).click();
  await expect(page.getByRole('dialog', { name: `Панель сделки ${second}` })).toBeVisible();
  await expect(page.getByRole('dialog', { name: `Панель сделки ${first}` })).toHaveCount(0);
  // щелчок внутри окна его не закрывает
  await page
    .getByRole('dialog', { name: `Панель сделки ${second}` })
    .getByRole('button', { name: /^Все/ })
    .click();
  await expect(page.locator('.dqp')).toBeVisible();
  // мимо — по пустому месту страницы, без кнопок и карточек
  const box = await page.locator('.dqp').boundingBox();
  const [x, y] = [box.x - 40, box.y + box.height - 10];
  expect(
    await page.evaluate(
      ([x, y]) => !document.elementFromPoint(x, y).closest('a, button, [data-quick-deal], .dqp'),
      [x, y],
    ),
  ).toBe(true);
  await page.mouse.click(x, y);
  await expect(page.locator('.dqp')).toHaveCount(0);
});
