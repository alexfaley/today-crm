// Общие стили — в главном наборе (правило должно работать во всех сценариях). Стили экранов (src/screens.jsx) приходят с задержкой, как в медленной сети: то, что рисует главный файл,
// уже оформлено без них. Статический сторож того же — tests/bundle-size.test.js.
import { test, expect } from './fixtures.js';

const DELAY = 10_000;
let lazyCssDone = 0;
test.beforeEach(async ({ page }) => {
  lazyCssDone = 0;
  await page.route(/\/assets\/(?!main-)[^/?]+\.css(\?.*)?$/, async route => {
    await new Promise(resolve => setTimeout(resolve, DELAY));
    await route.continue().catch(() => {});
    lazyCssDone++;
  });
});

// цвет, в который браузер переводит var(--имя) внутри элемента
const resolved = (locator, prop, value) =>
  locator.evaluate(
    (el, [prop, value]) => {
      const probe = document.createElement('i');
      probe.style[prop] = value;
      el.append(probe);
      const out = getComputedStyle(probe)[prop];
      probe.remove();
      return [getComputedStyle(el)[prop], out];
    },
    [prop, value],
  );

test('доска и левая панель оформлены до стилей экранов', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const board = page.locator('.board');
  await expect(board).toBeVisible();
  const [bg, pageBg] = await resolved(board, 'backgroundColor', 'var(--page-bg)');
  expect(bg).toBe(pageBg);
  const nav = page.locator('.nav-item:not(.active)').first();
  const [color, muted] = await resolved(nav, 'color', 'var(--dark-muted)');
  expect(color).toBe(muted);
  expect(lazyCssDone, 'стили экранов уже пришли — проверка ничего не доказала').toBe(0);
});
