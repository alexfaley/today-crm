// Отчёты не шире окна («горизонтальный скролл на несколько пикселей… не должен быть ни на одном
// мониторе»). Сторож: на каждой вкладке и ширинах популярных мониторов у страницы и у колонки отчётов нет
// горизонтальной прокрутки, в том числе при открытой боковой панели списка сделок. Полосы прокрутки настоящие
// (без --hide-scrollbars): именно они в окне владельца отнимают 15 px у ширины.
import { test, expect } from './fixtures.js';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const TABS = [
  'Мой день',
  'Директору',
  'Руководителю продаж',
  'Сравнение менеджеров',
  'Контроль менеджера',
  'Журнал действий',
];
const WIDTHS = [1280, 1440, 1512, 1728, 1920, 2560];
// виновник — элемент колонки отчётов правее её видимой части; в сообщении об ошибке виден его селектор и вылет в px.
// Внутренние полосы (таблицы, чипы журнала, вкладки) и панель списка (fixed внутри колонки) — задуманы
const overflow = page =>
  page.evaluate(() => {
    const doc = document.documentElement;
    const reports = document.querySelector('.reports');
    const found = [];
    if (doc.scrollWidth > doc.clientWidth) found.push(`документ +${doc.scrollWidth - doc.clientWidth}`);
    if (reports) {
      if (reports.scrollWidth > reports.clientWidth)
        found.push(`.reports +${reports.scrollWidth - reports.clientWidth}`);
      const limit = reports.getBoundingClientRect().left + reports.clientWidth;
      for (const el of reports.querySelectorAll('*')) {
        if (el.closest('.rep-table-wrap, .jr-types, .rep-tabs, .rep-drill, .rep-drill-scrim')) continue;
        const right = el.getBoundingClientRect().right;
        if (right > limit + 0.5)
          found.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} +${Math.round(right - limit)}`);
        if (found.length >= 5) break;
      }
    }
    return found;
  });

const LONG = 'Длинноеназваниебезпробеловдляпроверкипереноса'.repeat(2);
// воронка, этап, менеджер и сделка с названиями без пробелов: так ломаются подписи, таблицы и списки
async function seedLong(api) {
  const owner = (await api.get('/api/roles')).find(r => r.builtin === 'owner');
  const user = await api.post('/api/users', {
    name: LONG,
    email: `long-${Date.now().toString(36)}${process.pid}@example.test`,
    password: 'long-names-password',
    role_id: owner.id,
  });
  const pipeline = await api.post('/api/pipelines', { name: LONG });
  const stage = await api.post('/api/stages', { pipeline_id: pipeline.id, name: LONG, color: '#4a6fa5' });
  const [first] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const deal = await api.post('/api/deals', {
    name: LONG + 'Сделка',
    stage_id: stage.id || first.id,
    price: 123456789,
    owner_id: user.id,
  });
  await api.post('/api/tasks', {
    title: LONG,
    deal_id: deal.id,
    due_at: new Date(Date.now() - 3600_000).toISOString(),
    owner_id: user.id,
  });
}

test('отчёты: на всех вкладках и ширинах нет горизонтальной прокрутки', async ({ page, api }) => {
  test.setTimeout(120_000);
  await seedLong(api);
  await page.setViewportSize({ width: WIDTHS[0], height: 900 });
  await page.goto('/reports');
  await expect(page.getByRole('tab', { name: 'Директору' })).toBeVisible();
  for (const name of TABS) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => overflow(page), { message: `${name}, ${width}` }).toEqual([]);
    }
  }
});

test('отчёты: с открытой панелью списка сделок горизонтальной прокрутки нет', async ({ page, api }) => {
  await seedLong(api);
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Директору' }).click();
  await page.locator('.rep-card strong .rep-drill-num').first().click();
  await expect(page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' })).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => overflow(page), { message: String(width) }).toEqual([]);
  }
});

// документ целиком (html и body) не шире и не выше окна на доске, в карточке сделки и в отчётах; после фокуса в поиске
// и наведения на меню страница не уезжает (в Safari сдвигалась вся страница с меню и шапкой, причина —
// случайный масштаб Cmd+плюс: страница в окне уже обычной). CSS-zoom масштаб Safari не повторяет (vh не масштабируется), поэтому узкие ширины 1000 и 1100 заменяют его
test('страница целиком помещается в окно: доска, карточка сделки, отчёты, узкие окна', async ({ page, api }) => {
  test.setTimeout(180_000);
  const [stage] = await api.stages();
  const deal = await api.createDeal(LONG + 'Карточка', stage.id);
  const shape = () =>
    page.evaluate(() => {
      const doc = document.documentElement;
      const shell = document.querySelector('.app-shell');
      const main = document.querySelector('.main');
      const bar = document.querySelector('.topbar');
      const cut = [];
      // шапка и ряд фильтров не выходят за правый край окна (то, что обрезано, пользователь не увидит)
      for (const el of document.querySelectorAll('.topbar *, .tc-task-state *')) {
        const box = el.getBoundingClientRect();
        if (box.width && box.right > doc.clientWidth + 0.5)
          cut.push(
            `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} +${Math.round(box.right - doc.clientWidth)}`,
          );
        if (cut.length >= 3) break;
      }
      // оболочку нельзя сдвинуть и программно: focus и scrollIntoView её не сдвигают, clip не прокручивается
      for (const el of [shell, main, bar].filter(Boolean)) el.scrollLeft = 40;
      const shifted = [doc, document.body, shell, main].reduce((sum, el) => sum + (el?.scrollLeft || 0), 0);
      return {
        wide: doc.scrollWidth - doc.clientWidth,
        high: doc.scrollHeight - doc.clientHeight,
        left: shifted,
        top: doc.scrollTop + (shell?.scrollTop || 0),
        cut,
      };
    });
  for (const width of [1000, 1100, 1280, 1512, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ['/deals', `/deals/${deal.id}`, '/reports', '/tasks']) {
      await page.goto(path);
      await expect(page.locator('.app-shell')).toBeVisible();
      await page
        .getByRole('navigation')
        .getByRole('link', { name: /^Задачи/ })
        .hover();
      const search = page.getByRole('button', { name: /^Открыть фильтр/ }).first();
      if (await search.count()) await search.focus();
      await expect
        .poll(shape, { message: `${path}, ${width}` })
        .toEqual({ wide: 0, high: 0, left: 0, top: 0, cut: [] });
    }
  }
});
