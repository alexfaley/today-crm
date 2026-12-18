// Маски телефона и почты контакта, «+ Создать компанию» в поле сделки
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('новый контакт: телефоны по маске, «доб.» у рабочего, неверную почту не сохранить', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Маски'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  const name = uniqueName('Иван Маска');
  await form.getByRole('textbox', { name: 'Имя нового контакта' }).fill(name);

  const mobile = form.getByRole('textbox', { name: 'Мобильный телефон нового контакта' });
  await mobile.pressSequentially('89161234567');
  await expect(mobile).toHaveValue('+7 (916) 123-45-67');
  // лишняя цифра не набирается, стирание идёт по цифрам
  await mobile.press('5');
  await expect(mobile).toHaveValue('+7 (916) 123-45-67');
  await mobile.press('Backspace');
  await mobile.press('Backspace');
  await mobile.press('Backspace');
  await expect(mobile).toHaveValue('+7 (916) 123-4');
  await mobile.pressSequentially('5679');
  await expect(mobile).toHaveValue('+7 (916) 123-45-67');

  const work = form.getByRole('textbox', { name: 'Рабочий телефон нового контакта', exact: true });
  await work.pressSequentially('4951234567');
  await expect(work).toHaveValue('+7 (495) 123-45-67');
  await form.getByRole('textbox', { name: 'Рабочий телефон нового контакта: добавочный' }).fill('12');

  const email = form.getByRole('textbox', { name: 'Email нового контакта' });
  await email.fill('Ivan @Mail');
  await expect(email).toHaveValue('ivan@mail');
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('Проверьте почту');
  await expect(form).toBeVisible();
  await email.fill('ivan@mail.ru');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toHaveCount(0);

  const saved = (await api.deal(deal.id)).contacts.find(c => c.name === name);
  expect(saved.phone).toBe('+7 (916) 123-45-67');
  expect(saved.work_phone).toBe('+7 (495) 123-45-67 доб. 12');
  expect(saved.email).toBe('ivan@mail.ru');
});

test('поле «Компания» сделки: новая компания создаётся строкой «Создать компанию»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Без компании'), first.id);
  await page.goto(`/deals/${deal.id}`);
  const companyName = uniqueName('Ромашка');
  await page.locator('.deal-inline-row', { hasText: 'Компания' }).getByTitle('Изменить: Компания').click();
  await page.getByRole('searchbox', { name: 'Найти компанию' }).fill(companyName);
  await expect(page.getByText('Такой компании нет')).toBeVisible();
  await page.getByRole('option', { name: `Создать компанию «${companyName}»` }).click();
  await expect.poll(async () => (await api.deal(deal.id)).company_name).toBe(companyName);

  // то же название другими буквами — строки «Создать» нет, находится существующая
  const other = await api.createDeal(uniqueName('Вторая'), first.id);
  await page.goto(`/deals/${other.id}`);
  await page.locator('.deal-inline-row', { hasText: 'Компания' }).getByTitle('Изменить: Компания').click();
  await page.getByRole('searchbox', { name: 'Найти компанию' }).fill(companyName.toUpperCase());
  await expect(page.getByRole('option', { name: companyName })).toBeVisible();
  await expect(page.getByRole('option', { name: /Создать компанию/ })).toHaveCount(0);
});
