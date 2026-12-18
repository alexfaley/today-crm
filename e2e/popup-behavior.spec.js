// Поведение всплывающих меню, списков и окон (src/popup-behavior.js, src/use-dismiss.js). Проверяем и то,
// что должно работать, и то, чего модуль делать не должен: забирать фокус из поля ввода и у меню по наведению.
import { test, expect, uniqueName } from './fixtures.js';
import { card, WIDE } from './board.js';

// выпадашка «Тип задачи» в быстром окне сделки — наше меню выбора (PickMenu)
async function typeSelect(page, api) {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const name = uniqueName('Клавиатура');
  await api.createDeal(name, first.id);
  await page.goto('/deals');
  await card(page, name)
    .getByRole('button', { name: /^Задачи сделки/ })
    .click();
  const panel = page.getByRole('dialog', { name: `Панель сделки ${name}` });
  // тип задачи виден, когда постановка раскрыта
  await panel.getByRole('textbox', { name: 'Новая задача' }).click();
  return panel.getByRole('button', { name: 'Тип задачи' });
}

test('выпадашка с клавиатуры: Enter открывает, фокус на выбранном, стрелки, выбор возвращает фокус на кнопку', async ({
  page,
  api,
}) => {
  const trigger = await typeSelect(page, api);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('listbox', { name: 'Тип задачи' });
  await expect(list).toBeVisible();
  await expect(list.locator('[aria-selected="true"]')).toBeFocused();
  const before = await page.evaluate(() => document.activeElement.textContent);
  await page.keyboard.press('ArrowDown');
  const after = await page.evaluate(() => document.activeElement.textContent);
  expect(after).not.toBe(before);
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText(after.trim());
});

test('Esc закрывает меню и возвращает фокус на его кнопку', async ({ page, api }) => {
  const trigger = await typeSelect(page, api);
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox', { name: 'Тип задачи' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Тип задачи' })).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('меню по наведению не забирает фокус из поля поиска; подсказки при вводе тоже', async ({ page }) => {
  await page.goto('/deals');
  const search = page.locator('.top-search input').first();
  await search.click();
  await search.pressSequentially('ООО');
  await expect(search).toBeFocused();
  await page.locator('.side .theme-toggle').hover();
  await expect(page.getByRole('menu', { name: 'Тема и скин' })).toBeVisible();
  await expect(search).toBeFocused();
});

test('окно: Tab ходит только внутри, Esc или «Закрыть» возвращают фокус туда, откуда открыли', async ({ page }) => {
  await page.goto('/deals');
  const open = page.getByRole('button', { name: /новая сделка/i }).first();
  await open.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Новая сделка' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 40; i++) await page.keyboard.press('Tab');
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+Tab');
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});

test('меню у нижнего края окна не вылезает за экран', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Край'), first.id);
  // строк хватает, чтобы заполнить низкое окно; срок через год — в конце списка, задачи других тестов
  // не уезжают на следующую страницу (CI: просроченные вытеснили строку из quick-panel.spec.js)
  for (let i = 0; i < 12; i++)
    await api.post('/api/tasks', {
      title: uniqueName('Задача у края'),
      deal_id: deal.id,
      due_at: new Date(Date.now() + (365 + i) * 864e5).toISOString(),
    });
  await page.goto('/tasks');
  const rows = page.locator('.tc-task-data');
  await expect(rows.first()).toBeVisible();
  // последняя строка, которая ещё целиком на экране
  const index = await rows.evaluateAll(els => {
    let last = 0;
    els.forEach((el, i) => {
      if (el.getBoundingClientRect().bottom <= innerHeight) last = i;
    });
    return last;
  });
  await rows.nth(index).getByRole('button', { name: 'Перенести' }).click();
  const menu = page.getByRole('menu', { name: 'Перенести' });
  await expect(menu).toBeVisible();
  await expect.poll(() => menu.evaluate(el => Math.round(el.getBoundingClientRect().bottom) <= innerHeight)).toBe(true);
});

// Набрали текст, щёлкнули по воронке, вернулись в поле: подсказки открывались поверх окна фильтра
test('строка поиска с текстом: щелчок в поле — подсказки без фильтра; значок — фильтр без подсказок', async ({
  page,
}) => {
  await page.goto('/deals');
  const search = page.locator('.top-search input').first();
  const suggest = page.getByRole('listbox', { name: 'Подсказки поиска' });
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await search.click();
  await search.pressSequentially('ООО');
  await expect(suggest).toBeVisible();
  await page.locator('.total-label').click();
  await expect(suggest).toBeHidden();
  await search.click();
  await expect(suggest).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: /^Открыть фильтр/ }).click();
  await expect(panel).toBeVisible();
  await expect(suggest).toHaveCount(0);
  await panel.getByRole('button', { name: 'Готово', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(suggest).toHaveCount(0);
});
