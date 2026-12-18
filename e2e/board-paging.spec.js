// Доска на большой воронке: числа колонок считает сервер, карточки приходят по 50 и подгружаются при прокрутке,
// «выбрать все» в массовых действиях берёт все сделки по фильтру, а не только загруженные.
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE, column } from './board.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(WIDE);
});

test('колонка на 70 сделок: число с сервера, карточки подгружаются, «выбрать все» берёт все 70', async ({
  page,
  api,
}) => {
  const pipeline = await api.post('/api/pipelines', { name: uniqueName('Большая') });
  const [first] = await api.get(`/api/stages?pipeline_id=${pipeline.id}`);
  const prefix = uniqueName('Пачка');
  for (let i = 0; i < 70; i++) await api.createDeal(`${prefix} ${i}`, first.id);
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  const col = column(page, first.id);
  await expect(col.locator('.column-head')).toContainText('70 сделок');
  await expect(col.locator('[data-board-item]:not([data-board-item="ph"])')).toHaveCount(50);
  await expect(page.locator('.total-label')).toContainText('70 сделок: 70 000 ₽');
  // прокрутка до конца колонки подгружает остальные
  await col.getByRole('button', { name: /Показаны 50 из 70/ }).scrollIntoViewIfNeeded();
  await expect(col.locator('[data-board-item]:not([data-board-item="ph"])')).toHaveCount(70);
  await expect(col.getByRole('button', { name: /Показаны/ })).toHaveCount(0);

  // фильтр поиском — на сервере, по словам в любом порядке: «6 Пачка…» — сделки пачки с цифрой 6
  // в названии: 6, 16, 26, 36, 46, 56, 60–69 (если 6 есть в самой метке пачки — все 70)
  const withSix = Array.from({ length: 70 }, (_, i) => `${prefix} ${i}`).filter(name => name.includes('6')).length;
  await page.getByLabel('Поиск и фильтр').fill(`6 ${prefix}`);
  await expect(col.locator('.column-head')).toContainText(`${withSix} сделок`);
  await page.getByLabel('Поиск и фильтр').fill('');
  await expect(col.locator('.column-head')).toContainText('70 сделок');

  // массовое действие на все сделки по фильтру. Поиск пишется в адрес с паузой 300 мс (адрес = фильтр):
  // перезагрузка до записи вернёт «6 Пачка…» из адреса, поиск придёт после «выбрать все» и снимет выбор
  await expect(page).not.toHaveURL(/[?&]q=/);
  await page.reload();
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByText('Массовые действия').click();
  await col.getByRole('checkbox', { name: `Выбрать сделку ${prefix} 69`, exact: true }).check();
  await page.getByRole('button', { name: 'выбрать все 70' }).click();
  await expect(page.locator('.tc-bulk-sum')).toContainText('Выбрано 70');
  await page.getByRole('button', { name: 'ред. теги' }).click();
  await page.getByRole('dialog', { name: 'Редактировать теги' }).getByRole('textbox').fill('пачка-70');
  await page.getByRole('button', { name: 'Применить' }).click();
  await expect
    .poll(
      async () =>
        (await api.get(`/api/deals/facets?pipeline_id=${pipeline.id}`)).tags.find(([tag]) => tag === 'пачка-70')?.[1],
    )
    .toBe(70);
});
