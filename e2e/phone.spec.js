// Телефон: ширина 393 (обычный) и 320 (самый узкий). Страница не уезжает вбок, шапка не налезает сама на себя,
// меню открывается кнопкой. На телефоне своя оболочка (e2e/mobile.spec.js).
import { test, expect, uniqueName } from './fixtures.js';

const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
// соседние сегменты группы (.btn-group) делят рамку в 1 px — это не наложение
const overlap = (a, b) =>
  a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;

for (const width of [393, 320]) {
  test.describe(`ширина ${width}`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });

    test('основные экраны не шире телефона', async ({ page, api }) => {
      const [stage] = await api.stages();
      const deal = await api.createDeal(uniqueName('Телефон'), stage.id);
      for (const path of ['/', '/today', '/tasks', '/search', `/deals/${deal.id}`, '/reports', '/settings']) {
        await page.goto(path);
        await expect(page.getByRole('main')).toBeVisible();
        await page.waitForLoadState('networkidle');
        expect(await overflow(page), `${path}: страница шире экрана`).toBeLessThanOrEqual(0);
      }
    });

    // на телефоне вместо доски — сделки списком (мобильная версия): шапка с воронкой и «+», крупный поиск
    test('шапка сделок: кнопки не налезают друг на друга и помещаются в экран', async ({ page, api }) => {
      const [pipeline] = await api.pipelines();
      await page.goto(`/deals?pipeline=${pipeline.id}`);
      await expect(page.getByRole('button', { name: 'Новая сделка' })).toBeVisible();
      const header = page.locator('.m-top');
      const buttons = await header.getByRole('button').filter({ visible: true }).all();
      const boxes = (await Promise.all(buttons.map(button => button.boundingBox()))).filter(Boolean);
      expect(boxes.length).toBeGreaterThanOrEqual(3);
      for (const box of boxes) expect(box.x + box.width).toBeLessThanOrEqual(width);
      for (let i = 0; i < boxes.length; i++)
        for (let j = i + 1; j < boxes.length; j++)
          expect(overlap(boxes[i], boxes[j]), `кнопки ${i} и ${j} пересекаются`).toBe(false);
      const find = await page.getByRole('button', { name: /Контакт, телефон, сделка/ }).boundingBox();
      expect(find.x + find.width).toBeLessThanOrEqual(width);
    });

    test('меню открывается кнопкой и ведёт в раздел', async ({ page }) => {
      await page.goto('/');
      await page.getByRole('button', { name: 'Открыть меню' }).click();
      await page.getByRole('navigation').getByRole('link', { name: 'Задачи' }).click();
      await expect(page).toHaveURL(/\/tasks$/);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
  });
}
