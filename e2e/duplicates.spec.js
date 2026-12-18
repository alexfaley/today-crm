// Дубли контактов: найти, объединить с выбором значений, «Отменить»; предупреждение при создании.
import { test, expect, uniqueName } from './fixtures.js';

const phone = () => '+7 9' + String(Date.now()).slice(-9);

test('дубли находятся по телефону в разном написании, объединяются и откатываются', async ({ page, api }) => {
  const number = phone(),
    digits = number.replace(/\D/g, '');
  const first = uniqueName('Дубль'),
    second = uniqueName('Дубль'),
    // у каждого прогона своя почта: общая склеивала контакты Chromium, WebKit и повторов в одну группу
    email = `dupe-${digits.slice(-9)}@example.test`;
  await api.post('/api/contacts', { name: first, phone: number });
  await api.post('/api/contacts', {
    name: second,
    phone: `8 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9)}`,
    email,
    // накопленный дубль: защита от дублей пускает его только «Всё равно создать» администратора
    force_duplicate: true,
  });

  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByRole('button', { name: 'Найти дубли' }).click();
  const panel = page.getByRole('dialog', { name: 'Дубли контактов' });
  const group = panel.locator('.dupes-group').filter({ hasText: first }).filter({ hasText: second });
  await expect(group).toBeVisible();
  await expect(group).toContainText('тот же телефон');

  await group.getByRole('button', { name: 'Объединить' }).click();
  await panel
    .getByRole('radiogroup', { name: 'Главная запись' })
    .getByRole('radio', { name: new RegExp(first) })
    .click();
  await panel.getByRole('radiogroup', { name: 'Имя' }).getByRole('radio', { name: second }).click();
  await panel.getByRole('button', { name: 'Объединить 2' }).click();

  const toast = page.getByRole('status').filter({ hasText: 'Контакты объединены: 2' });
  await expect(toast).toBeVisible();
  await expect(panel.locator('.dupes-group').filter({ hasText: second })).toHaveCount(0);
  const found = await api.get('/api/contacts?q=' + encodeURIComponent(second));
  expect(found.filter(contact => contact.name === second).map(contact => contact.email)).toEqual([email]);

  await toast.getByRole('button', { name: 'Отменить' }).click();
  await expect(page.getByRole('status')).toContainText('Отменено');
  // умный поиск находит и похожие имена («Дубль …0» и «Дубль …1»): считаем точные
  const named = async name =>
    (await api.get('/api/contacts?q=' + encodeURIComponent(name))).filter(contact => contact.name === name).length;
  await expect.poll(() => named(first)).toBe(1);
  await expect.poll(() => named(second)).toBe(1);
});

test('форма нового контакта предупреждает о похожем', async ({ page, api }) => {
  const number = phone(),
    name = uniqueName('Уже есть');
  await api.post('/api/contacts', { name, phone: number });
  await page.goto('/contacts');
  await page.getByRole('button', { name: /НОВЫЙ КОНТАКТ/i }).click();
  await page.getByLabel('Мобильный').fill('8' + number.replace(/\D/g, '').slice(1));
  const hint = page.getByRole('status').filter({ hasText: 'Похоже, такая запись уже есть' });
  await expect(hint).toBeVisible();
  await hint.getByRole('button', { name: new RegExp(name) }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
});
