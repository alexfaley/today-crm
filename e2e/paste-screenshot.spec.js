// Скриншот из буфера обмена: вставка в примечание и в запись о звонке — миниатюра в ленте сделки.
import { test, expect, uniqueName } from './fixtures.js';

// 1×1 PNG в base64: «скриншот» для вставки
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

// вставка как из буфера: событие paste с файлом-картинкой без имени (так приходит снимок экрана)
const pasteImage = (page, label) =>
  page.getByRole('textbox', { name: label }).evaluate((el, data) => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.focus();
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, PNG);

async function openDeal(page, api) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Скриншот в ленте'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  return deal;
}

test('скриншот, вставленный в примечание, сохраняется с ним и виден миниатюрой', async ({ page, api }) => {
  const deal = await openDeal(page, api);
  await page.locator('.deal-compose-line-text').click(); // форма по умолчанию свёрнута в строку
  await page.getByRole('tab', { name: 'Примечание' }).click();
  const text = uniqueName('Примечание со скриншотом');
  await page.getByRole('textbox', { name: 'Написать примечание' }).fill(text);
  await pasteImage(page, 'Написать примечание');
  await expect(page.locator('.task-files')).toContainText('скриншот-');
  await page.locator('form.deal-compose').getByRole('button', { name: 'Добавить', exact: true }).click();
  const note = page.locator('.deal-note', { hasText: text });
  await expect(note.locator('.attachment-thumb')).toHaveCount(1);
  await expect(page.locator('.task-files')).toHaveCount(0);
  const saved = (await api.deal(deal.id)).notes.find(n => n.body === text);
  expect(saved.attachments.map(f => f.mime_type)).toEqual(['image/png']);
});

test('скриншот прикрепляется и к записи о звонке', async ({ page, api }) => {
  const deal = await openDeal(page, api);
  await page.locator('.deal-compose-line-text').click(); // форма по умолчанию свёрнута в строку
  await page.getByRole('tab', { name: 'Звонок' }).click();
  const text = uniqueName('Звонок со скриншотом');
  await page.getByRole('textbox', { name: 'Содержание коммуникации' }).fill(text);
  await pasteImage(page, 'Содержание коммуникации');
  await page.getByRole('button', { name: 'Записать', exact: true }).click();
  await expect(page.locator('.deal-communication', { hasText: text }).locator('.attachment-thumb')).toHaveCount(1);
  const saved = (await api.deal(deal.id)).communications.find(c => c.body === text);
  expect(saved.attachments).toHaveLength(1);
});

// примечание из одного скриншота, без текста
test('примечание без текста: только скриншот', async ({ page, api }) => {
  const deal = await openDeal(page, api);
  await page.locator('.deal-compose-line-text').click();
  const add = page.locator('form.deal-compose').getByRole('button', { name: 'Добавить', exact: true });
  // пустое примечание не уходит: после нажатия поле розовое
  await add.click();
  await expect(page.locator('form.deal-compose [contenteditable]').first()).toHaveClass(/is-missing/);
  await pasteImage(page, 'Написать примечание');
  await expect(page.locator('.task-files')).toContainText('скриншот-');
  await add.click();
  await expect(page.locator('.deal-note .attachment-thumb')).toHaveCount(1);
  const [saved] = (await api.deal(deal.id)).notes;
  expect(saved.body).toBe('');
  expect(saved.attachments).toHaveLength(1);
});
