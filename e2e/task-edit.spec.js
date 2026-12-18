// Задачи сделки: открытые задачи стоят в ленте по сроку и «разрезаются» новыми записями;
// в блоке задачи срок меняется кнопкой «Дата», его можно набрать с клавиатуры (исполнитель и тип — «Изменить
// задачу»); окно срока при редактировании задачи закрывается щелчком мимо.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

const day = offset => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  d.setHours(12, 0, 0, 0);
  return d;
};
const ddmmyyyy = d =>
  `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
const dealTasks = async (api, dealId) =>
  (await api.get('/api/tasks?state=all')).filter(task => task.deal_id === dealId);

test('вариант 2: просроченная — карточкой в ленте, будущие — у формы, напоминание о просроченных', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Задачи сделки'), first.id);
  await api.post('/api/tasks', { title: 'Просрочена вчера', deal_id: deal.id, due_at: day(-1).toISOString() });
  await api.post('/api/tasks', { title: 'Позвонить завтра', deal_id: deal.id, due_at: day(2).toISOString() }); // послезавтра: «завтра 12:00 UTC» ночью — уже сегодня по Москве
  // примечания — со следующей секунды: лента ставит карточку по времени создания с точностью до секунды, и при общей
  // секунде с частью примечаний карточка вставала между ними, в середину ленты, где её не увести с экрана
  await new Promise(resolve => setTimeout(resolve, 1050 - (Date.now() % 1000)));
  for (let i = 1; i <= 20; i++) await api.post(`/api/deals/${deal.id}/notes`, { body: `Примечание ${i}` });
  await page.goto(`/deals/${deal.id}`);

  // просроченная — карточкой с полем результата; будущая — строкой в списке у формы
  const card = page.locator('.urgent-task.is-overdue', { hasText: 'Просрочена вчера' });
  await expect(card.getByRole('textbox', { name: /Результат задачи/ })).toBeAttached();
  await expect(page.locator('.deal-open-tasks .open-task', { hasText: 'Позвонить завтра' })).toBeVisible();

  // карточка на экране — напоминания нет; увели ленту так, что карточки не видно, — «1 просроченная задача ↑/↓»,
  // щелчок везёт к ней (карточка старше примечаний и стоит с краю ленты; с какого — проверка ниже не предполагает)
  const reminder = page.locator('.overdue-reminder');
  const feed = page.locator('.timeline-scroll');
  await card.scrollIntoViewIfNeeded();
  await expect(reminder).toHaveCount(0);
  const nearTop = await card.evaluate(el => {
    const root = el.closest('.timeline-scroll');
    return el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop < root.scrollHeight / 2;
  });
  // лента может сама доехать к новой записи после обновления — уводим её и проверяем, пока не устоится
  await expect(async () => {
    await feed.evaluate((el, top) => (el.scrollTop = top ? el.scrollHeight : 0), nearTop);
    await expect(reminder).toHaveText(`1 просроченная задача ${nearTop ? '↑' : '↓'}`, { timeout: 1500 });
  }).toPass();
  await reminder.click();
  await expect(card).toBeInViewport();
  await expect(reminder).toHaveCount(0);

  // пока пишут — список у формы в полоске, в ней число просроченных
  await page.locator('.deal-compose-line-text').click();
  await page.getByRole('textbox', { name: 'Написать примечание' }).fill('пишу');
  const box = page.locator('.deal-open-tasks-box');
  await expect(box).toHaveClass(/is-folded/);
  await expect(box.locator('.open-tasks-strip')).toContainText('Задачи 1 · 1 просрочено');
});

test('блок задачи: срок с клавиатуры через «Дата», неверная дата подсвечивается', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Правка задачи'), first.id);
  await api.post('/api/tasks', { title: 'Уточнить бюджет', deal_id: deal.id, due_at: day(2).toISOString() }); // послезавтра: «завтра 12:00 UTC» ночью — уже сегодня по Москве
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.open-task-text', { hasText: 'Уточнить бюджет' }).click();
  const dialog = page.locator('.open-task .task-inline');

  await dialog.getByRole('button', { name: 'Срок задачи' }).click();
  const target = day(5);
  const dateInput = dialog.getByRole('textbox', { name: 'Дата задачи' });
  await dateInput.fill(ddmmyyyy(target));
  await dialog.getByRole('textbox', { name: 'Время задачи' }).fill('1030');
  await dialog.getByRole('textbox', { name: 'Время задачи' }).press('Enter');
  await expect(dialog.getByRole('dialog', { name: 'Срок задачи' })).toHaveCount(0);
  await expect
    .poll(async () => {
      const [task] = await dealTasks(api, deal.id);
      // срок читаем в часовом поясе браузера: в нём его и набирали (на CI тест сам живёт в UTC)
      const local = await page.evaluate(iso => {
        const due = new Date(iso);
        return [due.getDate(), due.getHours(), due.getMinutes()];
      }, task.due_at);
      return [...local, !!task.all_day];
    })
    .toEqual([target.getDate(), 10, 30, false]);

  // неверная дата подсвечивается и не сохраняется
  await dialog.getByRole('button', { name: 'Срок задачи' }).click();
  await dialog.getByRole('textbox', { name: 'Дата задачи' }).fill('31.02.2026');
  await dialog.getByRole('textbox', { name: 'Дата задачи' }).press('Enter');
  await expect(dialog.getByRole('textbox', { name: 'Дата задачи' })).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('dialog', { name: 'Срок задачи' })).toHaveCount(0);
});

test('изменить задачу: окно срока закрывается щелчком мимо и выбором времени', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Окно срока'), first.id);
  await api.post('/api/tasks', { title: 'Отправить КП', deal_id: deal.id, due_at: day(2).toISOString() });
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.open-task-text', { hasText: 'Отправить КП' }).click();
  await page.locator('.task-inline').getByRole('button', { name: 'Изменить задачу' }).click();
  const editor = page.getByRole('dialog', { name: 'Изменить задачу' });
  const panel = editor.getByRole('dialog', { name: 'Срок задачи' });

  await editor.getByRole('button', { name: 'Срок задачи' }).click();
  await expect(panel).toBeVisible();
  await editor.locator('.task-composer-entity').click(); // щелчок мимо окна срока
  await expect(panel).toHaveCount(0);

  await editor.getByRole('button', { name: 'Срок задачи' }).click();
  await panel.getByRole('button', { name: 'Весь день' }).click();
  await expect(panel).toHaveCount(0);
});

// Окно срока в «Создать задачу» из «…» вылезало за низ экрана — теперь всегда целиком на экране
test('окно срока в «Создать задачу» целиком на невысоком экране', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Окно на экране'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.getByRole('button', { name: 'Действия со сделкой' }).click();
  await page.getByRole('button', { name: 'Создать задачу' }).click();
  const editor = page.getByRole('dialog', { name: 'Новая задача' });
  await editor.getByRole('button', { name: 'Срок задачи' }).click();
  const panel = editor.getByRole('dialog', { name: 'Срок задачи' });
  await expect(panel).toBeVisible();
  await expect(panel).toBeInViewport({ ratio: 1 });
});
