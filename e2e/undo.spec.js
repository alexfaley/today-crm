// «Отменить» после действия: строка внизу экрана, кнопка и ⌘Z / Ctrl+Z возвращают сделку на место.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE, card, column, drag, massActions } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

test('перенос карточки отменяется кнопкой «Отменить»', async ({ page, api }) => {
  const [first, second] = await api.stages();
  const name = uniqueName('Отмена');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');

  await drag(page, card(page, name), column(page, second.id));
  const toast = page.getByRole('status');
  await expect(toast).toContainText(`Сделка перенесена в «${second.name}»`);
  await toast.getByRole('button', { name: 'Отменить' }).click();
  await expect(toast).toContainText('Отменено');
  await expect(column(page, first.id).getByText(name)).toBeVisible();
  await expect.poll(async () => (await api.deal(deal.id)).stage_id).toBe(first.id);
  await expect(toast).toBeHidden();
});

test('массовое удаление сделок отменяется сочетанием ⌘Z / Ctrl+Z', async ({ page, api }) => {
  const [first] = await api.stages();
  const names = [uniqueName('Удаление'), uniqueName('Удаление')];
  const deals = [];
  for (const name of names) deals.push(await api.createDeal(name, first.id));
  await page.goto('/');
  await massActions(page, names[0]);
  for (const name of names) await page.getByRole('checkbox', { name: `Выбрать сделку ${name}` }).check();
  await page
    .getByRole('toolbar', { name: 'Массовые действия со сделками' })
    .getByRole('button', { name: 'удалить' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Удалить сделки?' });
  // без причины закрытия не удалить
  await dialog.getByRole('listbox', { name: 'Причина отказа' }).getByRole('option').first().click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();

  const toast = page.getByRole('status');
  await expect(toast).toContainText('Удалены 2 сделки');
  for (const name of names) await expect(column(page, first.id).getByText(name)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(toast).toContainText('Отменено');
  for (const name of names) await expect(column(page, first.id).getByText(name)).toBeVisible();
  for (const deal of deals) expect((await api.deal(deal.id)).deleted_at ?? null).toBeNull();
});
