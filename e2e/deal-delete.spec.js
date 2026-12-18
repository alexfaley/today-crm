// Удаление сделки из меню «…» в карточке — только с причиной закрытия
import { test, expect, uniqueName } from './fixtures.js';
import { massActions } from './board.js';

test('сделку не удалить без причины; причина остаётся у сделки и в журнале', async ({ page, api }) => {
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Удалить с причиной'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.getByRole('button', { name: 'Действия со сделкой' }).click();
  await page.getByRole('button', { name: 'Удалить сделку' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Удалить сделку?' });
  const remove = dialog.getByRole('button', { name: 'Удалить сделку' });
  await expect(remove).toBeDisabled();
  await expect(dialog).toContainText('Выберите причину');
  const reason = (await dialog.getByRole('option').first().innerText()).trim();
  await dialog.getByRole('option').first().click();
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await api.get('/api/trash/deals?limit=500')).find(d => d.id === deal.id)?.loss_reason)
    .toBe(reason);
});

// «Закрыть сделку» в меню «…» — панель причин; меню, панель и правка названия закрываются щелчком мимо
test('«Закрыть сделку» из меню с причиной; щелчок мимо закрывает меню и отменяет правку названия', async ({
  page,
  api,
}) => {
  const [first] = await api.stages();
  const name = uniqueName('Закрыть из меню');
  const deal = await api.createDeal(name, first.id);
  await page.goto(`/deals/${deal.id}`);
  const actions = page.getByRole('button', { name: 'Действия со сделкой' });

  await actions.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.locator('.detail-timeline').click({ position: { x: 300, y: 300 } });
  await expect(page.getByRole('menu')).toHaveCount(0);

  await page.locator('.detail-heading h1').click();
  await page.locator('.deal-title-edit input').fill('недописанное');
  await page.locator('.detail-timeline').click({ position: { x: 300, y: 300 } });
  await expect(page.locator('.detail-heading h1')).toHaveText(name);

  await actions.click();
  await page.getByRole('button', { name: 'Закрыть сделку' }).click();
  const panel = page.getByRole('dialog', { name: 'Закрыть сделку' });
  const reason = (await panel.getByRole('option').first().innerText()).trim();
  await panel.getByRole('option').first().click();
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => (await api.deal(deal.id)).loss_reason).toBe(reason);
  await expect.poll(async () => (await api.deal(deal.id)).kind).toBe('lost');
});

// массовое удаление на доске — тоже только с причиной закрытия
test('массовое удаление: без причины кнопка «Удалить» недоступна, причина остаётся у сделки', async ({ page, api }) => {
  const [first] = await api.stages();
  const name = uniqueName('Массово удалить');
  const deal = await api.createDeal(name, first.id);
  await page.goto('/');
  await massActions(page, name);
  await page.getByRole('checkbox', { name: `Выбрать сделку ${name}` }).check();
  await page
    .getByRole('toolbar', { name: 'Массовые действия со сделками' })
    .getByRole('button', { name: /удал/i })
    .click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Удалить сделки?' });
  const remove = dialog.getByRole('button', { name: 'Удалить', exact: true });
  await expect(remove).toBeDisabled();
  const reasons = dialog.getByRole('listbox', { name: 'Причина отказа' });
  const reason = (await reasons.getByRole('option').first().innerText()).trim();
  await reasons.getByRole('option').first().click();
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect
    .poll(async () => (await api.get('/api/trash/deals?limit=500')).find(d => d.id === deal.id)?.loss_reason)
    .toBe(reason);
});
