// Меню «Сделки» открывается наведением: администратор переименовывает воронку, отправляет в архив и возвращает;
// удаляет пустую — в настройках воронки.
import { test, expect, uniqueName } from './fixtures.js';

test('переименовать, в архив и обратно в меню; удалить пустую воронку — в настройках', async ({ page, api }) => {
  const name = uniqueName('Воронка'),
    renamed = uniqueName('Переименована');
  const created = await api.post('/api/pipelines', { name });
  await page.goto('/');
  const openMenu = () => page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await openMenu();
  // значки строки появляются при наведении (имя во всю строку, без наведения значки не занимают места)
  const hoverRow = name => page.locator('.pipeline-menu-row', { hasText: name }).first().hover();

  await hoverRow(name);
  await page.getByRole('button', { name: `Переименовать: ${name}` }).click();
  await page.getByLabel(`Новое название воронки ${name}`).fill(renamed);
  await page.getByLabel(`Новое название воронки ${name}`).press('Enter');
  await expect(page.getByRole('link', { name: renamed, exact: true })).toBeVisible();

  await hoverRow(renamed);
  await page.getByRole('button', { name: `В архив: ${renamed}` }).click();
  await expect
    .poll(async () => (await api.get('/api/pipelines')).find(p => p.id === created.id).archived_at)
    .toBeTruthy();
  await page.getByRole('button', { name: /Архив/ }).filter({ hasText: 'Архив' }).click();
  await hoverRow(renamed);
  await page.getByRole('button', { name: `Вернуть из архива: ${renamed}` }).click();
  await expect
    .poll(async () => (await api.get('/api/pipelines')).find(p => p.id === created.id).archived_at)
    .toBeNull();

  // удалить воронку — только в настройках: в меню значка нет
  await hoverRow(renamed);
  await expect(page.getByRole('button', { name: `Удалить: ${renamed}` })).toHaveCount(0);
  await page.getByRole('link', { name: renamed, exact: true }).click();
  await page.getByRole('button', { name: 'НАСТРОИТЬ' }).click();
  await page.getByRole('button', { name: 'УДАЛИТЬ', exact: true }).click();
  await expect(page.getByRole('heading', { name: `Удалить воронку «${renamed}»?` })).toBeVisible();
  await page.getByRole('button', { name: 'Удалить воронку', exact: true }).click();
  await expect.poll(async () => (await api.get('/api/pipelines')).some(p => p.id === created.id)).toBe(false);
});

// в заголовке — новая воронка с именем на месте (с 02.12 рядом значок «Новая группа»); «Архив» над «Все сделки» — колонка справа
test('«+» создаёт воронку и сразу правит имя; архив открывается колонкой', async ({ page, api }) => {
  const name = uniqueName('Новая из меню');
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await page.getByRole('button', { name: 'Новая воронка', exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  const input = page.getByLabel('Новое название воронки Новая воронка');
  await expect(input).toBeFocused();
  await input.fill(name);
  await input.press('Enter');
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  const created = (await api.get('/api/pipelines')).find(p => p.name === name);
  expect(created).toBeTruthy();

  await api.patch(`/api/pipelines/${created.id}`, { archived: true });
  await page.reload();
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  await page.locator('.pipeline-menu-archive-toggle').click();
  const column = page.getByRole('region', { name: 'Архив воронок' });
  await expect(column.getByRole('link', { name, exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(column).toHaveCount(0);
});

test('«Архив» воронок открывается наведением и щелчком, наведение на воронки его закрывает', async ({ page }) => {
  await page.goto('/deals');
  await page.getByRole('navigation').getByRole('link', { name: 'Сделки' }).hover();
  const menu = page.locator('.pipeline-menu');
  await expect(menu).toBeVisible();
  const archive = page.getByRole('region', { name: 'Архив воронок' });
  await menu.locator('.pipeline-menu-archive-toggle').hover();
  await expect(archive).toBeVisible();
  await menu.locator('.pipeline-menu-scroll').first().hover();
  await expect(archive).toHaveCount(0);
  await menu.locator('.pipeline-menu-archive-toggle').click();
  await expect(archive).toBeVisible();
});
