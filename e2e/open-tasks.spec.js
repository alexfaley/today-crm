// Открытые задачи сделки — блоком над формой (п. 8 плана рисков, вариант А): поставили — строка в блоке, ближайшая
// сверху; «Выполнить» с результатом — задача уходит из блока в ленту карточкой.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('задача: в блоке над формой, после выполнения — в ленте', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Задачи блоком'), first.id);
  const day = offset => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    d.setHours(12, 0, 0, 0);
    return d.toISOString();
  };
  await api.post('/api/tasks', { title: 'Позже', deal_id: deal.id, due_at: day(5) });
  await api.post('/api/tasks', { title: 'Завтра звонок', deal_id: deal.id, due_at: day(2) });
  await page.goto(`/deals/${deal.id}`);
  const block = page.locator('.deal-open-tasks');
  await expect(block.locator('.open-task')).toHaveCount(2);
  await expect(block.locator('.open-task').first()).toContainText('Завтра звонок');
  await expect(page.locator('.done-task')).toHaveCount(0);
  const row = block.locator('.open-task', { hasText: 'Завтра звонок' });
  await row.getByRole('button', { name: 'Выполнить' }).click();
  await row.getByRole('textbox', { name: /Результат задачи/ }).fill('Дозвонились');
  await row.getByRole('button', { name: 'Готово' }).click();
  await expect(block.locator('.open-task')).toHaveCount(1);
  await expect(page.locator('.done-task', { hasText: 'Завтра звонок' })).toBeVisible();
});

// Экран менеджера: открытые задачи — в конце ленты и едут с ней; записей «Задача создана»
// и «Добавлена заметка» в ленте нет; день — в левой колонке; форма сворачивается в строку, когда ленту листают вверх.
test('лента сделки: задачи в ленте, лишних записей нет, форма сворачивается при прокрутке вверх', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Экран менеджера'), first.id);
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  await api.post('/api/tasks', { title: 'Позвонить утром', deal_id: deal.id, due_at: tomorrow });
  for (let i = 1; i <= 25; i++) await api.post(`/api/deals/${deal.id}/notes`, { body: `Примечание ${i}` });
  await page.goto(`/deals/${deal.id}`);
  const feed = page.locator('.timeline-scroll');
  await expect(feed.locator('.deal-open-tasks .open-task', { hasText: 'Позвонить утром' })).toBeVisible();
  await expect(feed.locator('.journal-day', { hasText: 'Сегодня' })).toHaveCount(1);
  await expect(feed).not.toContainText('Задача создана');
  await expect(feed).not.toContainText('Добавлена заметка');

  // форма по умолчанию свёрнута в строку, без пустоты под ней (24.11: оставалась высота всей формы)
  const form = page.locator('form.deal-compose');
  await expect(form).toHaveClass(/is-folded/);
  await expect(form.locator('.deal-compose-line')).toContainText('Примечание: введите текст');
  await expect.poll(async () => (await form.boundingBox()).height).toBeLessThan(70);
  // щелчок в текст строки — раскрывается примечание, курсор в поле
  await form.locator('.deal-compose-line-text').click();
  await expect(form).not.toHaveClass(/is-folded/);
  const note = form.getByRole('textbox', { name: 'Написать примечание' });
  await expect(note).toBeFocused();

  // начатый текст форму не сворачивает ни прокруткой, ни щелчком мимо
  await expect.poll(() => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(48);
  await note.fill('черновик');
  await feed.evaluate(el => el.scrollBy(0, -400));
  await page.locator('.timeline-head').click();
  await page.waitForTimeout(100);
  await expect(form).not.toHaveClass(/is-folded/);

  // пустая — сворачивается при прокрутке вверх
  await note.fill('');
  await feed.evaluate(el => el.scrollBy(0, 200));
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  // сворачивает прокрутка рукой (колесо); сдвиги самой страницы форму не сворачивают
  await feed.hover();
  await page.mouse.wheel(0, -400);
  await expect(form).toHaveClass(/is-folded/);

  // ссылка «Примечание» — меню видов записи; выбрали «Задача» — форма раскрыта на задаче
  await form.locator('.deal-compose-line-type').click();
  await page.getByRole('menuitemradio', { name: 'Задача' }).click();
  await expect(form).not.toHaveClass(/is-folded/);
  await expect(form.getByRole('tab', { name: 'Задача' })).toHaveAttribute('aria-selected', 'true');
  await expect(form.getByRole('textbox', { name: 'Что нужно сделать' })).toBeFocused();
  // пустая — сворачивается щелчком мимо, строка помнит вид записи
  await page.locator('.timeline-head').click();
  await expect(form).toHaveClass(/is-folded/);
  await expect(form.locator('.deal-compose-line')).toContainText('Задача: введите текст');
});

// Пока пишут в форму, открытые задачи сворачиваются в полоску «Задачи», наведение раскрывает
test('лента сделки: задачи сворачиваются в полоску, пока пишут в форму', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Полоска задач'), first.id);
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  await api.post('/api/tasks', { title: 'Перезвонить', deal_id: deal.id, due_at: tomorrow });
  await page.goto(`/deals/${deal.id}`);
  const box = page.locator('.deal-open-tasks-box');
  await expect(box).not.toHaveClass(/is-folded/);
  await page.locator('.deal-compose-line-text').click();
  const note = page.getByRole('textbox', { name: 'Написать примечание' });
  await note.fill('пишу примечание');
  await expect(box).toHaveClass(/is-folded/);
  await expect(box.locator('.open-tasks-strip')).toContainText('Задачи 1');
  await expect.poll(async () => (await box.boundingBox()).height).toBeLessThan(50);
  await box.hover();
  await expect(box).not.toHaveClass(/is-folded/);
  await expect(box.locator('.open-task', { hasText: 'Перезвонить' })).toBeVisible();
  await page.mouse.move(700, 5);
  await expect(box).toHaveClass(/is-folded/);
  // текст стёрли, курсор в поле — задачи в полоске; ушли из формы — раскрылись
  await note.fill('');
  await expect(box).toHaveClass(/is-folded/);
  await page.locator('.timeline-head').click();
  await expect(box).not.toHaveClass(/is-folded/);
});
