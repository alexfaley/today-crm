// Окно «Такой контакт уже есть» (ответ 409, src/DuplicateDialog.jsx): новый контакт с телефоном, который уже есть,
// не создаётся; менеджер заводит сделку с найденным контактом в выбранном этапе и дописывает в него почту
// В сделке тот же телефон — «Привязать к сделке».
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

const phone = () => '+7 9' + String(Date.now()).slice(-9);
const shots = process.env.E2E_SHOTS;

test('новый контакт с занятым телефоном: «Создать сделку с этим контактом» и «Дописать в контакт»', async ({
  page,
  api,
}) => {
  const number = phone(),
    name = uniqueName('Найденный'),
    email = `found-${number.slice(-9)}@example.test`;
  const found = await api.post('/api/contacts', { name, phone: number });
  const stages = await api.stages();
  const target = stages.filter(stage => stage.kind === 'active').at(-1);

  await page.goto('/contacts');
  await page.getByRole('button', { name: /НОВЫЙ КОНТАКТ/i }).click();
  await page.getByLabel('Имя').fill('Тот же');
  await page.getByLabel('Мобильный').fill('8' + number.replace(/\D/g, '').slice(1));
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Сохранить' }).click();

  const dialog = page.getByRole('dialog', { name: 'Такой контакт уже есть' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(name);
  await expect(dialog).toContainText('тот же телефон');
  await expect(dialog.getByRole('button', { name: 'Всё равно создать' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Этап' }).click();
  await page.getByRole('option', { name: target.name }).click();
  await dialog.getByLabel('Дописать в контакт новый телефон и почту').check();
  if (shots) await dialog.screenshot({ path: `${shots}/duplicate-dialog.png` });
  await dialog.getByRole('button', { name: 'Создать сделку' }).click();

  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  const dealId = Number(page.url().match(/\/deals\/(\d+)/)[1]);
  const deal = await api.get('/api/deals/' + dealId);
  expect(deal.contact_id).toBe(found.id);
  expect(deal.stage_id).toBe(target.id);
  expect((await api.get('/api/contacts/' + found.id)).email).toBe(email);
  // второй контакт не появился
  const same = await api.get('/api/contacts?q=' + encodeURIComponent(number.slice(-7)));
  expect(same.map(contact => contact.id)).toEqual([found.id]);
});

test('контакт в сделке с занятым телефоном — «Привязать к сделке»; у второй сделки контакта — предупреждение', async ({
  page,
  api,
}) => {
  const number = phone(),
    name = uniqueName('Уже клиент');
  const contact = await api.post('/api/contacts', { name, phone: number });
  const [stage] = await api.stages();
  const first = await api.post('/api/deals/quick', { stage_id: stage.id, contact_id: contact.id });
  const second = await api.createDeal(uniqueName('Вторая'), stage.id);

  await page.setViewportSize(WIDE);
  await page.goto('/deals/' + second.id);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  await form.getByRole('textbox', { name: 'Имя нового контакта' }).fill('Тот же клиент');
  await form.getByRole('textbox', { name: 'Мобильный телефон нового контакта' }).fill(number);
  await form.getByRole('button', { name: 'Создать', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Такой контакт уже есть' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Привязать к сделке' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.deal-contacts')).toContainText(name);

  const warning = page.getByRole('status').filter({ hasText: 'У контакта есть открытая сделка в этой воронке' });
  await expect(warning).toBeVisible();
  await expect(page.locator('.detail-tabs').getByRole('button', { name: /Другие сделки/ })).toContainText('1');
  if (shots) await page.screenshot({ path: `${shots}/deal-open-twin.png` });
  await warning.getByRole('button').click();
  await expect(page).toHaveURL(new RegExp('/deals/' + first.id));
});
