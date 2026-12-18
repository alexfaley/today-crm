// Страница поиска /search: запрос, воронка, статус сделки, «Свои даты»; фильтры живут в адресе страницы.
import { test, expect, uniqueName } from './fixtures.js';
import { pickDate } from './dates.js';

// дата по Москве со сдвигом в днях, ГГГГ-ММ-ДД
const mskDay = (shift = 0) =>
  new Date(Date.now() + shift * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
const result = (page, name) => page.getByRole('link', { name: new RegExp(`^${name}`) });

test('поиск с фильтрами по воронке, статусу и своим датам', async ({ page, api }) => {
  const pipelines = await api.pipelines();
  const [inbound] = await api.stages(0),
    outboundStages = await api.stages(1);
  const lost = outboundStages.find(stage => stage.kind === 'lost');
  const key = uniqueName('Поиск');
  await api.createDeal(`${key} входящая`, inbound.id);
  await api.createDeal(`${key} аутрич`, lost.id, { loss_reason: 'Дорого' });

  await page.goto('/search');
  await page.getByLabel('Поиск по CRM').fill(key);
  await expect(result(page, `${key} входящая`)).toBeVisible();
  await expect(result(page, `${key} аутрич`)).toBeVisible();

  // воронка: снять всё → пустой выбор с подсказкой, затем отметить одну
  await page.getByRole('button', { name: 'Воронка' }).click();
  await page.getByRole('button', { name: 'Снять всё' }).click();
  await expect(page.getByText('В фильтре ничего не отмечено.')).toBeVisible();
  await page.getByRole('listbox', { name: 'Воронка' }).getByRole('option', { name: pipelines[1].name }).click();
  await page.keyboard.press('Escape');
  await expect(result(page, `${key} аутрич`)).toBeVisible();
  await expect(result(page, `${key} входящая`)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`p=${pipelines[1].id}`));

  // статус: только открытые — закрытая сделка аутрича пропадает
  await page.getByRole('button', { name: 'Статус сделки' }).click();
  const states = page.getByRole('listbox', { name: 'Статус сделки' });
  await states.getByRole('option', { name: 'Успешные' }).click();
  await states.getByRole('option', { name: 'Закрытые' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/Ничего не найдено/)).toBeVisible();
  await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
  await expect(result(page, `${key} входящая`)).toBeVisible();

  // свои даты: сделки изменены сегодня — период с завтрашнего дня их не находит, со вчерашнего — находит
  await page.getByRole('button', { name: 'Период' }).click();
  await page.getByRole('option', { name: 'Свои даты' }).click();
  await pickDate(page, 'Период с', mskDay(1));
  await expect(page.getByText(/Ничего не найдено/)).toBeVisible();
  await pickDate(page, 'Период с', mskDay(-1));
  await pickDate(page, 'Период по', mskDay(1));
  await page.getByRole('button', { name: 'Готово' }).click();
  await expect(result(page, `${key} входящая`)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`d=custom&from=${mskDay(-1)}&to=${mskDay(1)}`));

  // адрес с фильтрами открывает ту же выдачу
  await page.reload();
  await expect(page.getByLabel('Поиск по CRM')).toHaveValue(key);
  await expect(result(page, `${key} входящая`)).toBeVisible();
  await expect(page.getByRole('button', { name: /—/ })).toBeVisible();
});
