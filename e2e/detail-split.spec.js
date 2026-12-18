// Разделитель карточки сделки: ширина данных слева тянется мышью и стрелками, упирается в 320 и 760 px (и в ленту
// не уже 327 px), двойной щелчок и Home возвращают 420, выбор переживает перезагрузку, узкое окно ужимает левую часть.
import { test, expect, uniqueName } from './fixtures.js';

const separatorOf = page => page.getByRole('separator', { name: 'Ширина данных карточки' });
const widthOf = async page => Number(await separatorOf(page).getAttribute('aria-valuenow'));

async function openDeal(page, api, width = 1600) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Разделитель'), stage.id);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/deals/${deal.id}`);
  await expect(separatorOf(page)).toBeVisible();
  return deal;
}

// тянем разделитель мышью на dx пикселей
async function drag(page, dx) {
  const box = await separatorOf(page).boundingBox();
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 4 });
  await page.mouse.up();
  return x + dx;
}

test('мышь: ширина тянется, упирается в края и сохраняется после перезагрузки', async ({ page, api }) => {
  await openDeal(page, api);
  const separator = separatorOf(page);
  await expect(separator).toHaveAttribute('aria-valuenow', '420');
  await expect(separator).toHaveAttribute('aria-valuemin', '320');
  await expect(separator).toHaveAttribute('aria-valuemax', '760');

  // ширина — от левого края раскладки до указателя
  const left = await page.evaluate(
    () => document.querySelector('[style*="--detail-left-width"]').getBoundingClientRect().left,
  );
  const pointer = await drag(page, 150);
  const dragged = await widthOf(page);
  expect(Math.abs(dragged - (pointer - left))).toBeLessThanOrEqual(1);
  expect(Math.abs(dragged - 570)).toBeLessThanOrEqual(6);
  // ширина уходит в стиль раскладки
  const styled = await page.evaluate(() =>
    getComputedStyle(document.querySelector('[style*="--detail-left-width"]')).getPropertyValue('--detail-left-width'),
  );
  expect(styled.trim()).toBe(`${dragged}px`);

  await drag(page, -1000);
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  await drag(page, 1500);
  await expect(separator).toHaveAttribute('aria-valuenow', '760');

  await drag(page, -200);
  const kept = await widthOf(page);
  await page.reload();
  await expect(separatorOf(page)).toHaveAttribute('aria-valuenow', String(kept));
});

test('правая кнопка мыши ширину не меняет', async ({ page, api }) => {
  await openDeal(page, api);
  const box = await separatorOf(page).boundingBox();
  await page.mouse.move(box.x + 2, box.y + 50);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(box.x + 202, box.y + 50, { steps: 5 });
  await page.mouse.up({ button: 'right' });
  await expect(separatorOf(page)).toHaveAttribute('aria-valuenow', '420');
});

test('клавиши и двойной щелчок', async ({ page, api }) => {
  await openDeal(page, api);
  const separator = separatorOf(page);
  await separator.focus();
  await separator.press('ArrowRight');
  await separator.press('ArrowRight');
  await expect(separator).toHaveAttribute('aria-valuenow', '460');
  await separator.press('ArrowLeft');
  await expect(separator).toHaveAttribute('aria-valuenow', '440');
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', '420');
  for (let i = 0; i < 10; i++) await separator.press('ArrowLeft');
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  await separator.dblclick();
  await expect(separator).toHaveAttribute('aria-valuenow', '420');
  // прочие клавиши ширину не трогают
  await separator.press('End');
  await separator.press('a');
  await expect(separator).toHaveAttribute('aria-valuenow', '420');
});

test('узкое окно ужимает левую часть, но не уже 320', async ({ page, api }) => {
  await openDeal(page, api);
  const separator = separatorOf(page);
  await separator.focus();
  for (let i = 0; i < 17; i++) await separator.press('ArrowRight');
  await expect(separator).toHaveAttribute('aria-valuenow', '760');
  // раскладка стала уже: ширина левой части = ширина раскладки − 327
  await page.setViewportSize({ width: 1100, height: 900 });
  const layout = await page.evaluate(
    () => document.querySelector('[style*="--detail-left-width"]').getBoundingClientRect().width,
  );
  await expect.poll(() => widthOf(page)).toBe(Math.min(760, Math.max(320, Math.round(layout) - 327)));
  // стрелка вправо дальше ленты не пускает
  const before = await widthOf(page);
  await separator.press('ArrowRight');
  expect(await widthOf(page)).toBeLessThanOrEqual(Math.max(before, 320));
});
