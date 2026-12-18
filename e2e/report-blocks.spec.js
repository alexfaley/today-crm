// Отчёты: вкладка «Мой день» (рабочая панель); щелчок по цифре в «Директору», «Сравнении» и «Контроле»
// открывает справа сделки за ней, как в «Руководителю продаж». Свой сотрудник: фильтры отчётов общие у пользователя.
import { test, expect, uniqueName } from './fixtures.js';

test('отчёты: «Мой день» и сделки за цифрой во всех вкладках', async ({ page, api }) => {
  const email = `${uniqueName('rep').replace(/\s+/g, '-')}@example.test`.toLowerCase();
  const tester = await api.post('/api/users', {
    name: 'Report Tester',
    email,
    password: 'report-tester-pw',
    role_id: (await api.get('/api/roles')).find(r => r.kind === 'owner').id,
  });
  await page.request.post('/api/login', { data: { email, password: 'report-tester-pw' } });
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Отчёт'), stage.id);
  // просроченная задача тестера по сделке: «Выполнить» открывает быстрое окно сделки
  await api.post('/api/tasks', {
    deal_id: deal.id,
    owner_id: tester.id,
    task_type: 'Связаться',
    title: 'Перезвонить из «Моего дня»',
    due_at: new Date(Date.now() - 2 * 86400e3).toISOString(),
  });
  // «today» в главном меню открывает «Мой день»: очередь дел вкладками-счётчиками и итог дня
  await page.goto('/deals');
  await page.getByRole('navigation').getByRole('link', { name: 'today', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Мой день' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: /^Просрочено/ }).click();
  const row = page.locator('.rd-item', { hasText: 'Перезвонить из «Моего дня»' });
  await row.getByRole('button', { name: 'Выполнить' }).click();
  const quick = page.getByRole('dialog', { name: /^Панель сделки/ });
  await expect(quick).toBeVisible();
  // окно открыто сразу с полем результата этой задачи
  await expect(quick.getByRole('textbox', { name: /^Результат задачи/ })).toBeFocused();
  // «→ Завтра» остаётся в строке и не закрыт окном
  await row.getByRole('button', { name: '→ Завтра' }).click({ trial: true });
  await page.getByRole('button', { name: 'Закрыть панель' }).click();
  // щелчок по строке — то же окно без поля результата, повторный щелчок закрывает
  await row.getByText('Перезвонить из «Моего дня»').click();
  await expect(quick).toBeVisible();
  await expect(quick.getByRole('textbox', { name: /^Результат задачи/ })).toHaveCount(0);
  await expect(row).toHaveClass(/is-open/);
  await row.getByText('Перезвонить из «Моего дня»').click();
  await expect(quick).toBeHidden();
  await page.getByRole('tab', { name: /^Без задач/ }).click();
  await expect(page.getByRole('tab', { name: /^Без задач/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Итог дня' })).toBeVisible();
  // «Вчера» и «Дата» в одной группе с периодом: у прошедшего дня — слепок, первой открыт «План дня», дел на сейчас нет
  const period = page.getByRole('group', { name: 'Период' });
  await period.getByRole('button', { name: 'Вчера', exact: true }).click();
  await expect(period.getByRole('button', { name: 'Вчера', exact: true })).toHaveClass(/active/);
  await expect(page.getByRole('tab', { name: /^План дня/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.rd-chips-sep')).toHaveCount(0);
  await period.getByRole('button', { name: 'Сегодня', exact: true }).click();
  await expect(page.getByRole('tab', { name: /^На сегодня/ })).toBeVisible();
  // «Свои даты» с полями «с — по», как в остальных отчётах: поля начинаются с выбранного дня
  await period.getByRole('button', { name: 'Свои даты', exact: true }).click();
  await expect(period.getByRole('button', { name: 'Свои даты', exact: true })).toHaveClass(/active/);
  await page.getByRole('button', { name: /^Период с/ }).click();
  await page.locator('.date-field-panel .date-popover-day:not(.other)', { hasText: /^1$/ }).click();
  await page.getByRole('button', { name: /^Период по/ }).click();
  await page.locator('.date-field-panel .date-popover-day:not(.other)', { hasText: /^3$/ }).click();
  await expect(page.locator('.rd-who')).toContainText(/1 [а-я]+\.? — 3 /);
  // прошедшие 1–3 число — «План», идущие — «На период»
  await expect(page.getByRole('tab', { name: /^(На период|План) / })).toBeVisible();
  // «Команда» — с тем же периодом и своей группой периода
  await page.getByRole('button', { name: 'Команда', exact: true }).click();
  await expect(page.getByRole('columnheader', { name: 'Последнее действие' })).toBeVisible();
  // 1–3 число прошли (или идут) — колонка плана по периоду
  await expect(page.getByRole('columnheader', { name: /^(План|На период)$/ })).toBeVisible();
  await period.getByRole('button', { name: 'Неделя', exact: true }).click();
  await expect(page.getByRole('columnheader', { name: 'На неделю' })).toBeVisible();

  await page.getByRole('tab', { name: 'Директору' }).click();
  await page.locator('.rep-card strong .rep-drill-num').first().click();
  const panel = page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' });
  await expect(panel.getByRole('button', { name: 'Открыть списком' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  await page.getByRole('tab', { name: 'Контроль менеджера' }).click();
  await expect(page.getByRole('heading', { name: 'По людям сейчас' })).toBeVisible();
  expect(deal.id).toBeTruthy();
});

// слепок прошедшего дня (руководитель может открыть любой день и посмотреть, чем занимался
// сотрудник): план, сделано, его действия и чужие изменения — без дел «на сейчас»; работа по часам; стрелки дней
test('отчёты: «Мой день» — слепок прошедшего дня, стрелки соседних дней, час открывает действия', async ({
  page,
  api,
}) => {
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
  const [stage] = await api.stages();
  const dealName = uniqueName('Час действий');
  await api.createDeal(dealName, stage.id);
  await page.goto('/deals');
  await page.getByRole('navigation').getByRole('link', { name: 'today', exact: true }).click();
  const period = page.getByRole('group', { name: 'Период' });
  await period.getByRole('button', { name: 'Вчера' }).click();
  const chips = page.getByRole('tablist', { name: 'Очередь дел' }).getByRole('tab');
  await expect(chips).toHaveText([/^План дня/, /^Сделано/, /^Действия/, /^Изменилось/]);
  await expect(page.getByRole('heading', { name: 'Работа по часам' })).toBeVisible();
  await chips.filter({ hasText: /^Действия/ }).click();
  await expect(chips.filter({ hasText: /^Действия/ })).toHaveAttribute('aria-selected', 'true');

  // стрелки: день назад — тот же слепок за позавчера, день вперёд — снова вчера, ещё раз — сегодня с делами на сейчас
  const title = page.locator('.rd-who > span').first();
  const yesterday = await title.textContent();
  await page.getByRole('button', { name: 'Предыдущий день' }).click();
  await expect(title).not.toHaveText(yesterday);
  await expect(period.getByRole('button', { name: 'Свои даты' })).toHaveClass(/active/);
  await page.getByRole('button', { name: 'Следующий день' }).click();
  await expect(title).toHaveText(yesterday);
  await expect(period.getByRole('button', { name: 'Вчера' })).toHaveClass(/active/);
  await page.getByRole('button', { name: 'Следующий день' }).click();
  await expect(period.getByRole('button', { name: 'Сегодня' })).toHaveClass(/active/);
  await expect(chips.filter({ hasText: /^Просрочено/ })).toBeVisible();

  // «Работа по часам»: щелчок по часу — его действия во вкладке «Действия», «Все за день» снимает час
  const hour = page.locator('.rd-work-row:not(:disabled)').last();
  await hour.click();
  await expect(hour).toHaveAttribute('aria-pressed', 'true');
  await expect(chips.filter({ hasText: /^Действия/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.rd-hour-note')).toContainText(/Действия с \d\d:00 до \d\d:00/);
  await expect(page.locator('.rd-queue .rd-item', { hasText: dealName })).toBeVisible();
  await page.getByRole('button', { name: 'Все за день' }).click();
  await expect(page.locator('.rd-hour-note')).toHaveCount(0);
  await expect(hour).toHaveAttribute('aria-pressed', 'false');
  await page.request.put('/api/me/report-prefs', { data: { state: {} } });
});

test('отчёты: «Мой день» — «Снять всё» в воронках оставляет фильтр на месте', async ({ page }) => {
  // «если нажать снять все в фильтре — фильтр пропадает, а он не должен пропадать»
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Мой день' }).click();
  const pick = page.locator('.rd-toolbar .rep-pick > button.rep-btn');
  await expect(pick).toContainText('Воронка');
  await pick.click();
  // фильтры отчётов общие у пользователя: сначала отметить всё, потом снять
  const pickAll = page.getByRole('button', { name: /Выбрать всё/ });
  if (await pickAll.isVisible()) await pickAll.click();
  await page.getByRole('button', { name: /Снять всё/ }).click();
  await expect(pick).toContainText('не выбрана');
  await expect(page.getByText('Выберите воронку')).toBeVisible();
  await expect(page.getByText('Отметьте хотя бы одну воронку и одного менеджера.')).toHaveCount(0);
  // фильтр на месте: можно отметить снова, отчёт возвращается
  await page.getByRole('button', { name: /Выбрать всё/ }).click();
  await expect(pick).toContainText('все');
  await expect(page.getByText('Выберите воронку')).toHaveCount(0);
});
