// Снимки экранов («внешний вид не проверяется» — овальные кнопки и наехавший кружок прошли все
// тесты). Эталоны снимает CI на Linux (шрифты как у сборки) и лежат рядом с тестом; любое расхождение в виде
// роняет CI. Локально сравнение выключено (другая отрисовка шрифтов): playwright.config.js, ignoreSnapshots.
// Данные — своя воронка с постоянными названиями; всё, что зависит от текущей даты, закрыто маской.
// Поменяли вид намеренно — обновите эталоны: в CI архив visual-snapshots, файлы — в e2e/visual.spec.js-snapshots/.
import { test, expect } from './fixtures.js';
import { WIDE } from './board.js';

const HOUR = 36e5;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();
const themes = ['light', 'graphite'];
// дата задачи под маской, но её ширина зависит от времени суток («Вчера», «30 нояб.») и сдвигает текст строки:
// ширина постоянная (CI однажды упал ночью на 1 % пикселей). Защита CSP запрещает встроенные стили (addStyleTag
// и опция снимка style не срабатывают), поэтому таблица стилей подключается через CSSOM — adoptedStyleSheets
const STEADY = '.qt-when { display: inline-block !important; width: 64px !important; overflow: hidden; }';
const steady = page =>
  page.evaluate(css => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, STEADY);

test.skip(({ browserName }) => browserName !== 'chromium', 'эталоны — по Chromium');

// тема — у сотрудника на сервере; после снимка возвращаем прежнюю, даже если тест упал
// и шаг пинга («Через 3 р. д.» на снимке пустой сделки) — тоже у сотрудника, тоже возвращаем
let themeBefore = null,
  pingBefore = null;
test.afterEach(async ({ api }) => {
  if (themeBefore) await api.put('/api/me/theme', { theme: themeBefore });
  if (pingBefore) await api.put('/api/me/ping-days', { days: pingBefore });
  themeBefore = pingBefore = null;
});

async function scene(api) {
  const pipeline = await api.post('/api/pipelines', { name: 'Снимок экрана' });
  const stages = (await api.get(`/api/stages?pipeline_id=${pipeline.id}`)).filter(s => s.kind === 'active');
  const person = await api.post('/api/contacts', { name: 'Иванов Пётр', position: 'директор по закупкам' });
  const busy = await api.createDeal('Поставка оборудования', stages[0].id, { contact_id: person.id, price: 250000 });
  await api.createDeal('Пилотный проект', stages[1].id, { contact_id: person.id, price: 90000 });
  const empty = await api.createDeal('Обучение команды', stages[0].id, { contact_id: person.id, price: 40000 });
  for (const [title, hours] of [
    ['Уточнить бюджет', -50],
    ['Отправить КП', -26],
    ['Созвон по итогам', 30],
  ])
    await api.post('/api/tasks', { title, deal_id: busy.id, due_at: at(hours) });
  return { pipeline, busy, empty };
}

for (const theme of themes)
  test(`вид: доска и быстрое окно, тема ${theme}`, async ({ page, api }) => {
    // тема — у сотрудника на сервере (её читает CRM после входа); прежнюю возвращаем после снимков
    const me = await api.get('/api/me');
    themeBefore = me.theme || 'auto';
    pingBefore = me.ping_days || 3;
    await api.put('/api/me/theme', { theme });
    await api.put('/api/me/ping-days', { days: 3 });
    await page.setViewportSize(WIDE);
    const { pipeline } = await scene(api);
    await page.goto(`/deals?pipeline=${pipeline.id}`);
    await steady(page);
    const board = page.locator('.board');
    await expect(board.getByText('Поставка оборудования')).toBeVisible();
    // страница в нужной теме: у тёмной — data-theme="graphite", у светлой атрибута нет
    if (theme === 'graphite') await expect(page.locator('html')).toHaveAttribute('data-theme', 'graphite');
    else await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    const dates = [page.locator('.card-updated'), page.locator('.card-task-status')];
    await expect(board).toHaveScreenshot(`board-${theme}.png`, { mask: dates, animations: 'disabled' });

    await page
      .getByRole('button', { name: 'Открыть сделку Поставка оборудования' })
      .getByRole('button', { name: /Просрочено/ })
      .click();
    const panel = page.getByRole('dialog', { name: 'Панель сделки Поставка оборудования' });
    await expect(panel.locator('.dqp-task')).toHaveCount(2);
    // ширина дат задач одинаковая — снимок не зависит от времени суток
    expect(
      await panel.locator('.qt-when').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().width))),
    ).toEqual([64, 64]);
    const moving = [panel.locator('.qt-when'), panel.locator('.dqp-state-link'), ...dates];
    await expect(panel).toHaveScreenshot(`quick-${theme}.png`, { mask: moving, animations: 'disabled' });

    await page
      .getByRole('button', { name: 'Открыть сделку Обучение команды' })
      .getByRole('button', { name: /^Задачи сделки/ })
      .click();
    const quiet = page.getByRole('dialog', { name: 'Панель сделки Обучение команды' });
    await expect(quiet.getByRole('status')).toContainText('Задач нет');
    await expect(quiet).toHaveScreenshot(`quick-empty-${theme}.png`, {
      mask: [quiet.locator('.dqp-state span')],
      animations: 'disabled',
    });
  });
