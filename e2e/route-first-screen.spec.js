// Ссылка на раздел открывается сразу этим разделом: прежде после входа на миг рисовались «Сделки»
// с той же строкой «Поиск и фильтр», а переход в нужный раздел стирал уже введённый текст. В CI на WebKit так падали
// тесты задач: поиск вводился в это окно, и список задач приходил без него.
import { test, expect } from './fixtures.js';

test('/tasks: строка поиска появляется только вместе с экраном задач', async ({ page }) => {
  await page.addInitScript(() => {
    window.__screens = [];
    const seen = () => {
      const input = !!document.querySelector('input[aria-label="Поиск и фильтр"]');
      const tasks = !!document.querySelector('[aria-label="Вид задач"]');
      const state = `${input ? 'поиск' : '-'}|${tasks ? 'задачи' : 'другое'}`;
      if (window.__screens.at(-1) !== state) window.__screens.push(state);
    };
    document.addEventListener('DOMContentLoaded', () =>
      new MutationObserver(seen).observe(document.body, { childList: true, subtree: true }),
    );
  });
  await page.goto('/tasks');
  await expect(page.getByRole('group', { name: 'Вид задач' })).toBeVisible();
  const screens = await page.evaluate(() => window.__screens);
  expect(screens).not.toContain('поиск|другое');
  expect(screens.at(-1)).toBe('поиск|задачи');
});
