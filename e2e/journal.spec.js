// «Отчёты → Журнал действий»: новое действие сотрудника видно в списке, поиск и тип его находят,
// по имени в сводке открывается карточка дня, запись открывается щелчком. Вкладка CRM отмечает время в системе.
import { test, expect, uniqueName } from './fixtures.js';

// дни журнала — по Москве, как на сервере; машина CI живёт по UTC
test.use({ timezoneId: 'Europe/Moscow' });

test('журнал действий: действие, поиск, тип, карточка дня и время в CRM', async ({ page, api }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  const [stage] = await api.stages();
  const name = uniqueName('Журнал');
  const deal = await api.createDeal(name, stage.id);
  const me = await api.get('/api/me');
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Журнал действий' }).click();
  await page.getByRole('button', { name: 'Сегодня', exact: true }).click();

  // вкладка на экране и человек в ней двигает мышью — минута в CRM отмечена
  await page.mouse.move(300, 300);
  const today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
  await expect
    .poll(async () => {
      const s = await api.get(`/api/reports/journal/summary?from=${today}&to=${today}&user_ids=${me.id}`);
      return s.users[0]?.presence_min || 0;
    })
    .toBeGreaterThan(0);

  await page.getByLabel('Найти в событиях').fill(name);
  const row = page.locator('.jr-row').filter({ hasText: name });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Сделка создана');
  await expect(row).toContainText('Новые записи');

  // галочки типов: «Все» снимает всё, «Этапы» его не показывают, «Новые записи» — показывают
  const types = page.getByRole('group', { name: 'Тип действия' });
  await types.getByRole('button', { name: 'Все', exact: true }).click();
  await expect(row).toHaveCount(0);
  await types.getByRole('button', { name: /^Этапы/ }).click();
  await expect(row).toHaveCount(0);
  await types.getByRole('button', { name: /^Новые записи/ }).click();
  await expect(row).toHaveCount(1);
  await types.getByRole('button', { name: /^Новые записи/ }).click();
  await expect(row).toHaveCount(0);
  await types.getByRole('button', { name: /^Все/ }).click();
  await expect(row).toHaveCount(1);

  // по всем сотрудникам — таблица; имя в ней открывает карточку дня
  const team = page.locator('.jr-team');
  if (await team.isVisible()) await team.getByRole('button', { name: me.name, exact: true }).click();
  const day = page.getByRole('region', { name: 'Сводка дня' });
  await expect(day).toContainText(me.name);
  await expect(
    day
      .locator('.jr-tile')
      .filter({ has: page.getByText('Действий', { exact: true }) })
      .locator('strong'),
  ).not.toHaveText('0');
  await expect(day.getByRole('img', { name: 'Действия и время в CRM по часам' })).toBeVisible();

  // запись журнала — настоящая ссылка (открыть в новой вкладке), обычный щелчок открывает сделку здесь
  await expect(row.getByRole('link')).toHaveAttribute('href', new RegExp(`/deals/${deal.id}$`));
  await row.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/deals/${deal.id}$`));
});

// фильтры отчётов запоминаются у пользователя, «Сохранить отчёт» кладёт отчёт в «Мои отчёты».
// В этом же файле: фильтры у тестового пользователя общие, тесты файла идут по очереди
test('отчёты: фильтры запоминаются, «Мои отчёты» открывают сохранённый отбор и удаляются', async ({ page }) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Контроль менеджера' }).click();
  const noTask = page.getByRole('button', { name: /Без задач/ });
  await expect(noTask).toHaveAttribute('aria-pressed', 'true');
  const saved = page.waitForResponse(r => r.url().includes('/api/me/report-prefs') && r.request().method() === 'PUT');
  await noTask.click();
  await saved;
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Контроль менеджера' })).toHaveAttribute('aria-selected', 'true');
  await expect(noTask).toHaveAttribute('aria-pressed', 'false');

  const name = uniqueName('Контроль без задач');
  await page.getByRole('button', { name: 'Сохранить отчёт' }).click();
  await page.getByRole('form', { name: 'Сохранить отчёт' }).getByLabel('Как назвать отчёт?').fill(name);
  await page.getByRole('form', { name: 'Сохранить отчёт' }).getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранено в «Мои отчёты»' })).toBeVisible();

  // другая вкладка и другие галочки, потом — сохранённый отчёт из подменю
  await noTask.click();
  await page.getByRole('tab', { name: 'Директору' }).click();
  const nav = page.getByRole('navigation').getByRole('link', { name: 'Отчёты' });
  await nav.hover();
  await page.locator('.section-menu-more').hover();
  const column = page.getByRole('region', { name: 'Мои отчёты' });
  await column.locator('.section-menu-row-name').filter({ hasText: name }).click();
  await expect(page.getByRole('tab', { name: 'Контроль менеджера' })).toHaveAttribute('aria-selected', 'true');
  await expect(noTask).toHaveAttribute('aria-pressed', 'false');

  // переименование карандашом прямо в подменю
  await page.mouse.move(900, 500);
  await nav.hover();
  await page.locator('.section-menu-more').click();
  const renamed = `${name} (Маша)`;
  await column.locator('.section-menu-row').filter({ hasText: name }).hover();
  await column.getByRole('button', { name: `Переименовать: ${name}` }).click();
  await column.getByLabel(`Название отчёта: ${name}`).fill(renamed);
  await page.keyboard.press('Enter');
  await expect(column.locator('.section-menu-row-name').filter({ hasText: renamed })).toBeVisible();

  // удаление: крестик, затем «Удалить»
  const row = column.locator('.section-menu-row').filter({ hasText: renamed });
  await row.hover();
  await row.getByRole('button', { name: `Удалить: ${renamed}` }).click();
  await row.getByRole('button', { name: `Точно удалить: ${renamed}` }).click();
  await expect(row).toHaveCount(0);
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});

// «Все сделки» по умолчанию, «Только новые лиды» — путь лидов периода; выбор запоминается
test('отчёты: переключатель «Все сделки / Только новые лиды»', async ({ page }) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Руководителю продаж' }).click();
  const all = page.getByRole('button', { name: 'Все сделки' }),
    fresh = page.getByRole('button', { name: 'Только новые лиды' });
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Сколько сделок пришло на этап за период')).toBeVisible();
  // «Сумма в работе» вместо «Успешно из закрытых»: цифра открывает сделки на этапе КП и дальше;
  // «Успешных сделок» и «Брошено сейчас» — тоже
  const kpis = page.locator('.rep-rop .rep-kpis');
  await expect(kpis.getByText('Сумма в работе')).toBeVisible();
  for (const [card, title] of [
    ['Сумма в работе', 'Все менеджеры · в работе на этапе КП и дальше'],
    ['Успешных сделок', 'Все менеджеры · успешные за период'],
    ['Брошено сейчас', 'Все менеджеры · брошенные сейчас'],
  ]) {
    await kpis.locator('div', { hasText: card }).locator('.rep-drill-num').first().click();
    const panel = page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' });
    await expect(panel).toContainText(title);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  }
  await fresh.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'Только сделки, созданные в выбранные дни' })).toBeVisible();
  await fresh.click();
  await expect(page.getByText('Сколько лидов периода дошли до этапа')).toBeVisible();
  await expect(page.getByText('Из лидов периода в сделку')).toBeVisible();
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});

// «Мой день» сохраняется в «Мои отчёты» с периодом и видом («не могу сохранить отчёт» — сервер
// не принимал вкладку day); «today» в меню после сохранённого отчёта — снова свой день на сегодня
test('«Мой день»: «Сохранить отчёт» запоминает период, «Мои отчёты» его открывают', async ({ page }) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Мой день' }).click();
  const period = page.getByRole('group', { name: 'Период' });
  await period.getByRole('button', { name: 'Неделя' }).click();
  await expect(period.getByRole('button', { name: 'Неделя' })).toHaveClass(/active/);

  const name = uniqueName('Мой день за неделю');
  await page.getByRole('button', { name: 'Сохранить отчёт' }).click();
  await page.getByRole('form', { name: 'Сохранить отчёт' }).getByLabel('Как назвать отчёт?').fill(name);
  await page.getByRole('form', { name: 'Сохранить отчёт' }).getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранено в «Мои отчёты»' })).toBeVisible();

  await period.getByRole('button', { name: 'Сегодня' }).click();
  await expect(period.getByRole('button', { name: 'Сегодня' })).toHaveClass(/active/);
  const nav = page.getByRole('navigation').getByRole('link', { name: 'Отчёты' });
  await nav.hover();
  await page.locator('.section-menu-more').hover();
  const column = page.getByRole('region', { name: 'Мои отчёты' });
  await column.locator('.section-menu-row-name').filter({ hasText: name }).click();
  await expect(page.getByRole('tab', { name: 'Мой день' })).toHaveAttribute('aria-selected', 'true');
  await expect(period.getByRole('button', { name: 'Неделя' })).toHaveClass(/active/);

  // «today» в меню — свой день на сегодня
  await page.mouse.move(900, 500);
  await page.getByRole('navigation').getByRole('link', { name: 'today' }).click();
  await expect(period.getByRole('button', { name: 'Сегодня' })).toHaveClass(/active/);

  const saved = (await (await page.request.get('/api/me/reports')).json()).find(r => r.name === name);
  expect(saved.filters.day).toEqual({ view: 'day', period: 'week' });
  await page.request.delete(`/api/me/reports/${saved.id}`);
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});

// история браузера в отчётах («нажму назад — попадаю на воронку… проверь так все отчёты»):
// вкладка, период, день «Моего дня», панель сделок — шаги истории; «Назад» возвращает прежний экран, ссылка — тот же
test('отчёты: «Назад» по переходам и ссылка — вкладки, день «Моего дня», панель сделок', async ({ page }) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  const [pipeline] = await (await page.request.get('/api/pipelines')).json();
  await page.goto(`/deals?pipeline=${pipeline.id}`);
  await page.getByRole('navigation').getByRole('link', { name: 'today' }).click();
  const tab = name => page.getByRole('tab', { name, exact: true });
  const dayPeriod = page.getByRole('group', { name: 'Период' });
  await expect(tab('Мой день')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.rd-who')).toBeVisible();
  // месяц → день из «По дням» (с месяцем в подписи)
  await dayPeriod.getByRole('button', { name: 'Месяц' }).click();
  await expect(page.locator('.rd-day-name').first()).toHaveText(/\d+ \S+/);
  const dayButton = page.locator('.rd-day').nth(1);
  await dayButton.click();
  await expect(dayPeriod.getByRole('button', { name: 'Свои даты' })).toHaveClass(/active/);
  await expect(page).toHaveURL(/custom/);
  const dayLink = page.url();
  // другая вкладка и её период
  await tab('Руководителю продаж').click();
  await expect(tab('Руководителю продаж')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('group', { name: 'Период' }).getByRole('button', { name: '7 дней' }).click();
  await expect(page.getByRole('group', { name: 'Период' }).getByRole('button', { name: '7 дней' })).toHaveClass(
    /active/,
  );
  // панель сделок за цифрой
  await page.locator('.rep-drill-num').first().click();
  await expect(page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' })).toBeVisible();

  // «Назад» — только по переходам: панель закрылась, вкладка с тем же периодом; день; месяц (день открыт из него); воронка
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' })).toHaveCount(0);
  await expect(tab('Руководителю продаж')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('group', { name: 'Период' }).getByRole('button', { name: '7 дней' })).toHaveClass(
    /active/,
  );
  await page.goBack();
  await expect(tab('Мой день')).toHaveAttribute('aria-selected', 'true');
  await expect(dayPeriod.getByRole('button', { name: 'Свои даты' })).toHaveClass(/active/);
  await page.goBack();
  await expect(dayPeriod.getByRole('button', { name: 'Месяц' })).toHaveClass(/active/);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/deals\\?pipeline=${pipeline.id}$`));

  // ссылка на день открывает тот же день
  await page.goto(dayLink);
  await expect(tab('Мой день')).toHaveAttribute('aria-selected', 'true');
  await expect(dayPeriod.getByRole('button', { name: 'Свои даты' })).toHaveClass(/active/);
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});

test('отчёты: «Назад» — контроль, сравнение, журнал; фильтры и поиск не шаги', async ({ page }) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  await page.goto('/reports');
  const tab = name => page.getByRole('tab', { name, exact: true });
  await tab('Контроль менеджера').click();
  const noTask = page.getByRole('button', { name: /Без задач/ });
  await expect(noTask).toHaveAttribute('aria-pressed', 'true');
  await noTask.click();
  await expect(noTask).toHaveAttribute('aria-pressed', 'false');
  await tab('Сравнение менеджеров').click();
  await expect(tab('Сравнение менеджеров')).toHaveAttribute('aria-selected', 'true');
  await tab('Журнал действий').click();
  const types = page.getByRole('group', { name: 'Тип действия' });
  const stages = types.getByRole('button', { name: /^Этапы/ });
  const pressed = await stages.getAttribute('aria-pressed');
  await stages.click();
  await expect(stages).not.toHaveAttribute('aria-pressed', pressed);
  // набор текста — без шагов: «Назад» сразу возвращает прежний отбор типов
  const search = page.getByLabel('Найти в событиях');
  await search.pressSequentially('абв');
  await expect(page).toHaveURL(/%D0%B0%D0%B1%D0%B2|абв/);
  const typed = page.url();

  // галочки, типы и набор текста — без шагов: «Назад» идёт по вкладкам, отбор на них остаётся
  await page.goBack();
  await expect(tab('Сравнение менеджеров')).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(tab('Контроль менеджера')).toHaveAttribute('aria-selected', 'true');
  await expect(noTask).toHaveAttribute('aria-pressed', 'false');

  // ссылка с поиском журнала открывает тот же отбор
  await page.goto(typed);
  await expect(tab('Журнал действий')).toHaveAttribute('aria-selected', 'true');
  await expect(search).toHaveValue('абв');
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});
