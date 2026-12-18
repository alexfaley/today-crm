// Доска сделок в тестах: столбец этапа, карточка по названию сделки, перенос мышкой, режим массовых действий.
import { expect } from '@playwright/test';

export const column = (page, stageId) => page.locator(`[data-stage-id="${stageId}"]`);
export const card = (page, name) => page.getByRole('button', { name: `Открыть сделку ${name}`, exact: true });
export const lossDialog = page => page.getByRole('dialog', { name: 'Почему не получилось?' });

// закрытые этапы стоят справа: широкое окно, чтобы вся воронка помещалась без прокрутки (колонки по 300 px)
export const WIDE = { width: 2700, height: 900 };

// перенос как рукой: нажать, сдвинуть за порог, провести до столбца, отпустить
export async function drag(page, from, to) {
  const start = await from.boundingBox(),
    target = await to.boundingBox();
  const x = start.x + start.width / 2,
    y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y + 8, { steps: 3 });
  await page.mouse.move(target.x + target.width / 2, target.y + 120, { steps: 15 });
  await page.mouse.up();
}

// режим «Массовые действия» на доске: сначала доска загрузилась (карточка сделки name видна), потом меню «Ещё».
// Под нагрузкой всего набора тестов щелчок до загрузки доски иногда не включал режим — галочек у карточек не было
export async function massActions(page, name) {
  await expect(card(page, name)).toBeVisible();
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByText('Массовые действия').click();
  await expect(page.getByRole('checkbox', { name: `Выбрать сделку ${name}` })).toBeVisible();
}
