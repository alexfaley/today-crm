// Выполненные задачи в ленте сделки: многострочная задача с результатом
// наезжала на запись выше. Заголовок был <button> — Safari не разрывает кнопку по строкам, а журнал выравнивает записи
// по опорной линии, которую Safari брал у галочки. Теперь записи идут строго друг под другом в обоих браузерах,
// строки многострочного текста разделены пробелом, задача открывается щелчком и клавишей Enter.
import { test, expect, uniqueName } from './fixtures.js';

const LONG =
  'Расчёт МАФ «капля»: проект, производство, доставка, монтаж, ТЗ на фундамент\n' +
  'Из митинг-репорта по встрече 22.10.2026 (Юлия, Антон; Артём, Павел).\n' +
  'Creative Group проектирует, производит и монтирует каплевидный навес, по основанию делаем только ТЗ.';

test('выполненные многострочные задачи не наезжают друг на друга', async ({ page, api }) => {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Лента: многострочные задачи'), stage.id);
  for (const [title, result] of [
    [LONG, '2026-11-10: посчитано'],
    ['Контроль: какой отзыв по КП навеса?', 'повторю, сказали изучат до недели\nсвязались, но общались с Антоном'],
    [LONG, ''],
  ]) {
    const task = await api.post('/api/tasks', {
      title,
      task_type: 'Связаться',
      deal_id: deal.id,
      due_at: new Date(Date.now() + 86400000).toISOString(),
    });
    await api.patch(`/api/tasks/${task.id}`, { completed: true, result });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/deals/${deal.id}`);
  const rows = page.locator('.done-task');
  await expect(rows).toHaveCount(3);
  const boxes = await rows.evaluateAll(els => els.map(el => el.getBoundingClientRect()).map(r => [r.top, r.bottom]));
  for (let i = 1; i < boxes.length; i++)
    expect(boxes[i][0], `запись ${i + 1} начинается раньше, чем кончилась запись ${i}`).toBeGreaterThanOrEqual(
      boxes[i - 1][1] - 0.5,
    );
  // строки текста через пробел, без слипания «фундаментИз»
  await expect(rows.first().locator('.done-task-title')).toContainText('на фундамент Из митинг-репорта');
  // задача открывается с клавиатуры: блок под строкой
  await rows.first().locator('.done-task-title').focus();
  await page.keyboard.press('Enter');
  await expect(rows.first().locator('.task-inline')).toBeVisible();
});
