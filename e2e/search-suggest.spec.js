// Подсказки поиска, вариант B + C (по отзыву «Экоферма ×8 — чем они отличаются?»): компания
// со сводкой и её сделками, у сделки сумма и этап, «почему нашлось»; «N сделок» и «Все N списком» ведут на страницу
// «Поиск» с готовым фильтром
import { test, expect, uniqueName } from './fixtures.js';

test('подсказки поиска: компания со сводкой, факты сделок, ссылки на страницу «Поиск» с фильтром', async ({
  page,
  api,
}) => {
  const stages = await api.stages();
  const open = stages.find(s => s.kind === 'active'),
    lost = stages.find(s => s.kind === 'lost');
  const name = uniqueName('Фермер');
  const company = await api.post('/api/companies', { name });
  await api.createDeal(name, open.id, { company_id: company.id, price: 410000 });
  await api.createDeal(name, open.id, { company_id: company.id, price: 250000 });
  await api.createDeal(name, lost.id, { company_id: company.id, loss_reason: 'Дорого' });
  const contactName = uniqueName('Козлов');
  const contact = await api.post('/api/contacts', { name: contactName, company_id: company.id });
  const other = uniqueName('Поставка');
  await api.createDeal(other, open.id, { contact_id: contact.id });
  // сделка названа как компания — в подсказке её контакт, чтобы одинаковые строки различались
  await api.createDeal(name, open.id, { company_id: company.id, contact_id: contact.id });

  await page.goto('/deals');
  const search = page.locator('.top-search input').first();
  await search.click();
  await search.fill(name);
  const box = page.getByRole('listbox', { name: 'Подсказки поиска' });
  const head = box.locator('.ss-company', { hasText: name });
  await expect(head.locator('.ss-counts')).toContainText('4 сделки');
  await expect(head.locator('.ss-counts')).toContainText('3 открыты');
  await expect(head.locator('.ss-deal')).toHaveCount(3);
  await expect(head.locator('.ss-why', { hasText: `контакт: ${contactName}` })).toHaveCount(1);
  await expect(head.locator('.ss-deal', { hasText: '410 000' })).toHaveCount(1);
  await expect(head.getByRole('button', { name: /ещё 1 закрытая/ })).toBeVisible();

  // «2 открыты» — страница «Поиск»: сделки компании, только открытые, плашка компании
  await head.getByRole('button', { name: '3 открыты' }).click();
  await expect(page).toHaveURL(/\/search\?/);
  const params = new URL(page.url()).searchParams;
  expect([params.get('type'), params.get('co'), params.get('st')]).toEqual(['deals', String(company.id), 'active']);
  await expect(page.getByRole('button', { name: `Убрать фильтр по компании ${name}` })).toBeVisible();
  await expect(page.locator('.search-page-row')).toHaveCount(3);
  await page.getByRole('button', { name: `Убрать фильтр по компании ${name}` }).click();
  await expect(page).not.toHaveURL(/co=/);

  // сделка нашлась по контакту — подпись «по контакту»
  await page.goto('/deals');
  await search.click();
  await search.fill(contactName);
  await expect(box.locator('.ss-deal', { hasText: other })).toContainText('по контакту');
  // «Все N списком» — страница «Поиск» с тем же запросом
  await box.locator('.ss-foot').getByRole('button').click();
  await expect(page).toHaveURL(/\/search\?q=.+&type=deals/);

  // опечатка «переставил две буквы» — одна правка: «фермре» находит «Фермер»
  await page.goto('/deals');
  await search.click();
  await search.fill('фермре');
  await expect(box.locator('.ss-company', { hasText: name })).toBeVisible();

  // совпало не название — под строкой «где нашлось»; поля, которые строка уже показывает (должность), не повторяются
  const boss = uniqueName('Руководитель');
  await api.post('/api/contacts', { name: uniqueName('Лебедев'), position: `${boss} направления` });
  await api.post('/api/contacts', { name: uniqueName('Орлов'), tags: `${boss}-клуб` });
  await page.goto('/deals');
  await search.click();
  await search.fill(boss);
  await expect(box.locator('.ss-found', { hasText: 'Теги' })).toContainText(boss);
  await expect(box.locator('.ss-found', { hasText: 'Должность' })).toHaveCount(0);
  await expect(box).toContainText(`${boss} направления`);
});
