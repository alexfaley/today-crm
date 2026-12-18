// Новый контакт в карточке сделки: «+ Добавить» сразу открывает форму со всеми полями контакта,
// компания сделки подставлена; другая компания — контакт к ней, сделка при своей; у сделки без компании — её получает
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

const contactOf = async (api, dealId, name) => (await api.deal(dealId)).contacts.find(c => c.name === name);

test('новый контакт: поля команды, компания сделки подставлена, другая — новая компания, сделка при своей', async ({
  page,
  api,
}) => {
  await page.setViewportSize(WIDE);
  const fieldName = uniqueName('tg');
  await api.post('/api/custom-fields', { entity_type: 'contact', name: fieldName, field_type: 'text' });
  const company = await api.post('/api/companies', { name: uniqueName('Брусника') }); // в ответе только id
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Контакт в сделке'), first.id, { company_id: company.id });
  await page.goto(`/deals/${deal.id}`);

  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  await expect(form.getByRole('textbox', { name: 'Имя нового контакта' })).toBeFocused();
  await expect(form.getByRole('textbox', { name: 'Компания нового контакта' })).toHaveValue(/Брусника/);
  await expect(form).toContainText(fieldName);

  const name = uniqueName('Ермак Сергей');
  const other = uniqueName('Подрядчик');
  await form.getByRole('textbox', { name: 'Имя нового контакта' }).fill(name);
  await form.getByRole('textbox', { name: 'Компания нового контакта' }).fill(other);
  await expect(form).toContainText('нет в базе — создадим новую');
  await expect(form).toContainText('у сделки останется');
  await form.locator('.deal-contact-new-row', { hasText: fieldName }).locator('input').fill('@ermak');
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toHaveCount(0);

  const saved = await contactOf(api, deal.id, name);
  expect(saved.company_name).toBe(other);
  expect(saved.custom_fields.find(f => f.name === fieldName).value).toBe('@ermak');
  expect((await api.deal(deal.id)).company_id).toBe(company.id);
});

test('новый контакт у сделки без компании отдаёт ей свою; выбор существующего — ссылкой', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const companyName = uniqueName('Невада');
  const company = await api.post('/api/companies', { name: companyName });
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Сделка без компании'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });

  await form.getByRole('button', { name: 'Выбрать из существующих' }).click();
  await expect(page.getByRole('textbox', { name: 'Найти контакт' })).toBeVisible();
  await page.getByRole('button', { name: 'Создать новый контакт' }).click();

  const name = uniqueName('Лев Волков');
  await form.getByRole('textbox', { name: 'Имя нового контакта' }).fill(name);
  await form.getByRole('textbox', { name: 'Компания нового контакта' }).fill(companyName);
  await expect(form).toContainText('станет и компанией сделки');
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(async () => (await api.deal(deal.id)).company_id).toBe(company.id);
});

// своё поле контакта — прямо из формы нового контакта, только администратор
test('новый контакт: «+ поле контакта» создаёт поле, его сразу можно заполнить', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Поле из формы'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  const fieldName = uniqueName('VK');
  await form.getByRole('button', { name: '+ поле контакта' }).click();
  await form.getByRole('textbox', { name: 'Название нового поля (поле контакта)' }).fill(fieldName);
  await form.getByRole('textbox', { name: 'Название нового поля (поле контакта)' }).press('Enter');
  const row = form.locator('.deal-contact-new-row', { hasText: fieldName });
  await expect(row).toBeVisible();
  const name = uniqueName('Новиков Пётр');
  await form.getByRole('textbox', { name: 'Имя нового контакта' }).fill(name);
  await row.locator('input').fill('vk.com/novikov');
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toHaveCount(0);
  const saved = await contactOf(api, deal.id, name);
  expect(saved.custom_fields.find(f => f.name === fieldName).value).toBe('vk.com/novikov');
});

// строка нового поля: название, тип, ✓ и ✕ в одну строку под последним полем, «Только из API» под ней
// (✓ и ✕ висели строкой ниже, список типа лез на поля, всплывала подсказка браузера)
for (const [label, size] of [
  ['компьютер', WIDE],
  ['телефон 375', { width: 375, height: 700 }],
]) {
  test(`новый контакт: строка нового поля — одна строка, ${label}`, async ({ page, api }) => {
    await page.setViewportSize(size);
    const [first] = await api.stages();
    const deal = await api.createDeal(uniqueName('Строка поля'), first.id);
    await page.goto(`/deals/${deal.id}`);
    await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
    const form = page.getByRole('form', { name: 'Новый контакт' });
    await form.getByRole('button', { name: '+ поле контакта' }).click();
    const row = form.getByRole('form', { name: 'Новое поле контакта' });
    const name = row.getByRole('textbox', { name: /Название нового поля/ });
    await expect(name).toHaveAttribute('autocomplete', 'off');
    const box = async locator => (await locator.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    const [n, type, ok, cancel, apiOnly, last] = await Promise.all([
      box(name),
      box(row.locator('.pick-menu-button')),
      box(row.getByRole('button', { name: 'Добавить поле' })),
      box(row.getByRole('button', { name: 'Не добавлять поле' })),
      box(row.getByText('Только из API')),
      box(form.getByRole('textbox', { name: 'Должность нового контакта' })),
    ]);
    const mid = b => b.y + b.height / 2;
    for (const other of [type, ok, cancel]) expect(Math.abs(mid(other) - mid(n))).toBeLessThan(4);
    expect(type.x).toBeGreaterThan(n.x + n.width - 1);
    expect(ok.x).toBeGreaterThan(type.x);
    expect(cancel.x).toBeGreaterThan(ok.x);
    expect(cancel.x + cancel.width).toBeLessThanOrEqual(size.width);
    expect(n.y).toBeGreaterThan(last.y + last.height - 1); // под последним полем
    expect(apiOnly.y).toBeGreaterThan(n.y + n.height - 1); // «Только из API» под строкой
    // тип открывается поверх формы и не выходит за окно
    await row.locator('.pick-menu-button').click();
    const list = await box(page.locator('.pick-menu-list').first());
    expect(list.x).toBeGreaterThanOrEqual(0);
    expect(list.x + list.width).toBeLessThanOrEqual(size.width);
  });
}

// «+ Добавить» в «Контактах»: форма прокручена в видимую часть, курсор в «Имя»
for (const [label, size] of [
  ['низкое окно', { width: 1280, height: 520 }],
  ['телефон 375', { width: 375, height: 600 }],
]) {
  test(`новый контакт: форма в видимой части, курсор в «Имя», ${label}`, async ({ page, api }) => {
    await page.setViewportSize(size);
    const [first] = await api.stages();
    const deal = await api.createDeal(uniqueName('Фокус в имя'), first.id);
    await page.goto(`/deals/${deal.id}`);
    await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
    const name = page
      .getByRole('form', { name: 'Новый контакт' })
      .getByRole('textbox', { name: 'Имя нового контакта' });
    await expect(name).toBeFocused();
    await expect(name).toBeInViewport({ ratio: 1 });
  });
}
