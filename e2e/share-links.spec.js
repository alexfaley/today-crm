// Ссылки на экраны с фильтрами: адрес несёт фильтр; коллега открывает ссылку и видит то же
import { test, expect, uniqueName } from './fixtures.js';
import { WIDE } from './board.js';

test('«Все сделки»: фильтр в адресе, ссылка в новой вкладке открывает то же', async ({ page, api, context }) => {
  await page.setViewportSize(WIDE);
  const key = uniqueName('Ссылка');
  const [firstStage] = await api.stages();
  const other = await api.post('/api/pipelines', { name: uniqueName('Воронка ссылки') });
  const [otherStage] = await api.get(`/api/stages?pipeline_id=${other.id}`);
  await api.createDeal(`${key} своя`, firstStage.id);
  await api.createDeal(`${key} другая`, otherStage.id);
  await page.goto('/deals/all');
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  await panel.getByLabel('Название сделки').fill(key);
  await panel.getByRole('button', { name: /^Воронки:/ }).click();
  const list = panel.getByRole('listbox', { name: 'Воронки' });
  await list.getByRole('button', { name: 'Все значения' }).click();
  await list.getByRole('option', { name: other.name }).click();
  await panel.getByRole('button', { name: 'Готово' }).click();
  await expect(page).toHaveURL(/\/deals\/all\?f=/);
  // адрес пишется через 300 мс после каждой правки фильтра: название попадает в него раньше воронки,
  // поэтому ссылку берём, только когда в ней уже есть выбранная воронка (в медленном Safari на CI иначе гонка)
  const urlFilter = () => JSON.parse(new URL(page.url()).searchParams.get('f') || '{}');
  await expect.poll(() => urlFilter().pipelineIds).toEqual([other.id]);
  const link = page.url();

  const colleague = await context.newPage();
  await colleague.setViewportSize(WIDE);
  await colleague.goto(link);
  await expect(colleague.getByRole('button', { name: new RegExp(`Воронки: ${other.name}`) }).first()).toBeVisible();
  await expect(colleague.getByText(`${key} другая`).first()).toBeVisible();
  await expect(colleague.getByText(`${key} своя`)).toHaveCount(0);
});

test('«Задачи»: вкладка и поиск в адресе', async ({ page, context }) => {
  await page.setViewportSize(WIDE);
  const key = uniqueName('Поиск задач');
  await page.goto('/tasks');
  await page.getByRole('tab', { name: 'Все', exact: true }).click();
  await page.getByLabel('Поиск и фильтр').fill(key);
  await expect(page).toHaveURL(/\/tasks\?.*state=all/);
  await expect(page).toHaveURL(/q=/);
  const colleague = await context.newPage();
  await colleague.setViewportSize(WIDE);
  await colleague.goto(page.url());
  await expect(colleague.getByLabel('Поиск и фильтр')).toHaveValue(key);
  await expect(colleague.getByRole('tab', { name: 'Все', exact: true })).toHaveAttribute('aria-selected', 'true');
});

// вкладка отчётов запоминается у пользователя на сервере (/api/me/report-prefs), а пользователь у всех потоков e2e
// один: соседний тест, открывший «Мой день» или «Контроль менеджера», оставлял вкладку без кнопок периода, и щелчок
// по «7 дней» ждал 30 с (CI WebKit; повтор падал так же). Экран открываем ссылкой на «Директору»
// за 30 дней: ссылка важнее своих настроек
const CEO = `/reports?r=${encodeURIComponent(JSON.stringify({ tab: 'ceo', reports: { preset: 'month' } }))}`;
const linkOf = p => JSON.parse(new URL(p.url()).searchParams.get('r') || '{}');
// экран готов, когда настройки с сервера и ссылка применены и адрес переписан полными условиями (с людьми):
// щелчок раньше этого перебивался ссылкой, период возвращался к 30 дням, и запись своего периода не уходила
const opened = p => expect.poll(() => Array.isArray(linkOf(p).reports?.owners)).toBe(true);

test('«Отчёты»: период в адресе', async ({ page, context }) => {
  await page.setViewportSize(WIDE);
  await page.goto(CEO);
  await opened(page);
  await page.getByRole('button', { name: '7 дней', exact: true }).first().click();
  // адрес меняется через 300 мс после щелчка: ждём «7 дней» в самой ссылке
  await expect.poll(() => linkOf(page).reports?.preset).toBe('week');
  const link = page.url();
  // у коллеги в своих настройках другой период — ссылка важнее
  const colleague = await context.newPage();
  await colleague.setViewportSize(WIDE);
  await colleague.goto(CEO);
  await opened(colleague);
  // свой период коллеги записан на сервер (запись идёт через 600 мс после щелчка) — ждём сам ответ, без паузы наугад
  const saved = colleague.waitForResponse(
    r =>
      r.url().includes('/me/report-prefs') &&
      r.request().method() === 'PUT' &&
      JSON.parse(r.request().postData() || '{}').state?.reports?.preset === 'today',
  );
  await colleague.getByRole('button', { name: 'Сегодня', exact: true }).first().click();
  expect((await saved).ok()).toBe(true);
  await colleague.goto(link);
  await expect(colleague.getByRole('button', { name: '7 дней', exact: true }).first()).toHaveClass(/active/);
});
