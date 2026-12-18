// Причины отказа в окне закрытия сделки: выбор, новая причина, у администратора — переименовать, скрыть, удалить.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE, card, column, drag, lossDialog } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

async function openLossDialog(page, api, prefix) {
  const stages = await api.stages();
  const open = stages[0],
    lost = stages.find(stage => stage.kind === 'lost');
  const name = uniqueName(prefix);
  const deal = await api.createDeal(name, open.id);
  await page.goto('/');
  await drag(page, card(page, name), column(page, lost.id));
  await expect(lossDialog(page)).toBeVisible();
  return { deal, lost, name };
}

test('новая причина, добавленная в окне, сразу закрывает сделку с ней', async ({ page, api }) => {
  const { deal, lost, name } = await openLossDialog(page, api, 'Новая причина');
  const dialog = lossDialog(page),
    reason = uniqueName('Ушли в тишину');
  await dialog.getByRole('button', { name: 'Новая причина' }).click();
  await dialog.getByLabel('Новая причина отказа').fill(reason);
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await expect(dialog).toBeHidden();
  await expect(column(page, lost.id).getByText(name)).toBeVisible();
  await expect.poll(async () => (await api.deal(deal.id)).loss_reason).toBe(reason);
  expect((await api.get('/api/loss-reasons')).some(row => row.name === reason)).toBe(true);
});

test('администратор переименовывает, скрывает и удаляет причину прямо в окне', async ({ page, api }) => {
  const renamed = uniqueName('Переименована'),
    hidden = uniqueName('Скрыть'),
    removed = uniqueName('Удалить');
  const first = await api.post('/api/loss-reasons', { name: uniqueName('Старое имя') });
  const toHide = await api.post('/api/loss-reasons', { name: hidden });
  const toRemove = await api.post('/api/loss-reasons', { name: removed });
  const { deal } = await openLossDialog(page, api, 'Правка причин');
  const dialog = lossDialog(page),
    option = text => dialog.getByRole('option', { name: text, exact: true });

  await dialog.getByRole('button', { name: `Переименовать: ${first.name}` }).click();
  await dialog.getByLabel(`Новое название причины ${first.name}`).fill(renamed);
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await expect(option(renamed)).toBeVisible();
  await expect(option(first.name)).toHaveCount(0);

  await dialog.getByRole('button', { name: `Скрыть: ${hidden}` }).click();
  await dialog.getByRole('button', { name: 'Скрыть', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText(`«${hidden}» скрыта из выбора`);
  await expect(option(hidden)).toHaveCount(0);

  await dialog.getByRole('button', { name: `Удалить: ${removed}` }).click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText(`«${removed}» удалена`);
  await expect(option(removed)).toHaveCount(0);

  const rows = await api.get('/api/loss-reasons');
  expect(rows.find(row => row.id === first.id)?.name).toBe(renamed);
  expect(rows.find(row => row.id === toHide.id)?.hidden).toBeTruthy();
  expect(rows.some(row => row.id === toRemove.id)).toBe(false);

  // окно закрыли без выбора — сделка не закрыта
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  expect((await api.deal(deal.id)).loss_reason || '').toBe('');
});
