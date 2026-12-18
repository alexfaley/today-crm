// Поздний ответ сервера не откатывает свежие правки: сделка с доски открывается сразу, свежие данные
// дочитываются следом; если они приходят после того, как человек уже добавил тег, они не должны его стирать.
// Такой сбой Safari ловил под нагрузкой в «теги в шапке сделки».
import { test, expect, uniqueName } from './fixtures.js';
import { card, WIDE } from './board.js';

test('поздний ответ сервера не стирает только что добавленные теги', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [stage] = await api.stages();
  const name = uniqueName('Поздний ответ');
  const deal = await api.createDeal(name, stage.id);
  // ответы, запрошенные до первого сохранения (без тегов), приходят на 3 секунды позже ответов после сохранения:
  // старые данные обгоняют новые — так бывает под нагрузкой
  let saved = false;
  await page.route(new RegExp(`/api/deals/${deal.id}$`), async route => {
    if (route.request().method() !== 'GET') {
      saved = true;
      return route.continue();
    }
    const late = !saved;
    try {
      const response = await route.fetch();
      const body = await response.json();
      if (late) await new Promise(resolve => setTimeout(resolve, 3000));
      await route.fulfill({ response, json: body });
    } catch {
      // тест уже закончился, страница закрыта — придержанный ответ больше не нужен
    }
  });
  await page.goto('/');
  await card(page, name).hover();
  await card(page, name).click();
  const hero = page.locator('.detail-id');
  await hero.getByRole('button', { name: 'Добавить тег' }).click();
  const input = page.getByLabel('Новый тег');
  await input.fill('Первый');
  await input.press(',');
  // поздний ответ (без тегов) приходит здесь
  await page.waitForTimeout(3500);
  await input.fill('Второй');
  await input.press(',');
  await expect.poll(async () => (await api.deal(deal.id)).tags, { timeout: 10_000 }).toBe('Первый, Второй');
});
