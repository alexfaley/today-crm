// Правки команды: «Пинг» без текста, подсказки записей о звонке, перетаскивание файла в поле,
// крестик у поля фильтра, плашки условий в строке поиска и общий крестик.
import { test, expect, uniqueName } from './fixtures.js';
import { card } from './board.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

async function openDeal(page, api, name) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName(name), stage.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-compose-line-text').click(); // форма по умолчанию свёрнута в строку
  return deal;
}

test('«Пинг» ставится без текста и виден в сделке одним типом', async ({ page, api }) => {
  const deal = await openDeal(page, api, 'Пинг без текста');
  await page.getByRole('tab', { name: 'Пинг' }).click();
  await expect(page.locator('.deal-compose [data-placeholder="Можно без текста"]')).toBeVisible();
  await page.locator('form.deal-compose').getByRole('button', { name: 'Поставить', exact: true }).click();
  await expect
    .poll(async () => (await api.deal(deal.id)).tasks.map(t => [t.task_type, t.title]))
    .toEqual([['пинг', '']]);
  await expect(page.locator('.open-task-title')).toHaveCount(0);
});

test('запись о звонке: подсказка в поле, подписи под полем нет', async ({ page, api }) => {
  await openDeal(page, api, 'Подсказки звонка');
  const placeholder = page.locator('.deal-compose .rich-editable');
  for (const [tab, hint] of [
    ['Звонок', 'Результат звонка'],
    ['Письмо', 'Что было в письме'],
    ['Сообщение', 'Что решили в переписке'],
  ]) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    await expect(placeholder).toHaveAttribute('data-placeholder', hint);
  }
  await expect(page.getByText('Запись для истории сделки')).toHaveCount(0);
});

test('файл, перетащенный в поле записи, прикрепляется', async ({ page, api }) => {
  await openDeal(page, api, 'Перетаскивание файла');
  await page.getByRole('tab', { name: 'Примечание' }).click();
  const zone = page.locator('.deal-compose .rich-editable-wrap');
  const drag = (type, name) =>
    zone.evaluate(
      (el, [kind, data, file]) => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], file, { type: 'image/png' }));
        el.dispatchEvent(new DragEvent(kind, { dataTransfer: transfer, bubbles: true, cancelable: true }));
      },
      [type, PNG, name],
    );
  await drag('dragenter', 'макет.png');
  await drag('dragover', 'макет.png');
  await expect(zone).toHaveClass(/is-dropping/);
  await drag('drop', 'макет.png');
  await expect(zone).not.toHaveClass(/is-dropping/);
  await expect(page.locator('.task-files')).toContainText('макет.png');
});

test('фильтр сделок: крестик у поля, плашки условий и общий крестик', async ({ page, api }) => {
  const [first] = await api.stages();
  const key = uniqueName('Плашки');
  await api.createDeal(`${key} А`, first.id);
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();

  // крестик у выбранного поля очищает только его
  await panel.getByRole('button', { name: /^Задачи:/ }).click();
  await panel.getByRole('listbox', { name: 'Задачи' }).getByRole('option', { name: 'Есть открытые задачи' }).click();
  const tasksField = panel.locator('.df-pick', { has: page.getByRole('button', { name: /^Задачи:/ }) });
  await tasksField.getByRole('button', { name: 'Очистить поле' }).click();
  await expect(panel.getByRole('button', { name: 'Задачи: Все значения' })).toBeVisible();
  await expect(tasksField.getByRole('button', { name: 'Очистить поле' })).toHaveCount(0);

  // «Все значения» с галочками на каждом пункте: снятая галочка пункта оставляет все остальные этапы
  const [, second] = await api.stages();
  await panel.getByRole('button', { name: /^Этапы:/ }).click();
  await panel.getByRole('listbox', { name: 'Этапы' }).getByRole('option', { name: second.name }).click();
  await expect(panel.getByRole('button', { name: /^Этапы: \d+ из \d+$/ })).toBeVisible();
  await panel.getByRole('listbox', { name: 'Этапы' }).getByRole('button', { name: 'Все значения' }).click();
  await expect(panel.getByRole('button', { name: 'Этапы: Все значения' })).toBeVisible();
  await panel.getByRole('heading', { name: 'СВОЙСТВА СДЕЛОК' }).click(); // закрыть список

  // фильтр на лету: плашки и доска меняются при выборе, без «Применить»
  await panel.getByLabel('Название сделки', { exact: true }).fill(key);
  await panel.getByRole('button', { name: /^Задачи:/ }).click();
  await panel.getByRole('listbox', { name: 'Задачи' }).getByRole('option', { name: 'Без открытых задач' }).click();
  const chips = page.locator('.search-chips');
  await expect(chips).toContainText(`Название: ${key}`);
  await expect(chips).toContainText('Задачи: без открытых задач');
  await expect(page.getByRole('button', { name: 'Открыть фильтр, условий: 2' })).toBeVisible();
  await panel.getByRole('button', { name: 'Закрыть' }).click();
  await expect(card(page, `${key} А`)).toBeVisible();
  await expect(chips).toContainText('Задачи: без открытых задач');
  // крестик плашки снимает одно условие сразу
  await page.getByRole('button', { name: 'Убрать: Задачи: без открытых задач' }).click();
  await expect(chips).not.toContainText('Задачи');
  await expect(chips).toContainText(`Название: ${key}`);
  await expect(card(page, `${key} А`)).toBeVisible();

  // общий крестик: все условия разом
  await page.getByRole('button', { name: 'Сбросить поиск и все фильтры' }).click();
  await expect(page.locator('.search-chips')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Открыть фильтр', exact: true })).toBeVisible();
});

test('подсказка в поле видна и после щелчка, и после стёртого текста, на каждой вкладке', async ({ page, api }) => {
  await openDeal(page, api, 'Подсказка после стирания');
  const field = page.locator('.deal-compose .rich-editable');
  const shownHint = () => field.evaluate(el => getComputedStyle(el, '::before').content);
  await page.getByRole('tab', { name: 'Звонок', exact: true }).click();
  await field.click();
  await page.keyboard.type('abc');
  await expect.poll(shownHint).toBe('none');
  // стираем с запасом: лишний Backspace в пустом поле оставляет в нём невидимый перевод строки
  for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace');
  await expect.poll(shownHint).toBe('"Результат звонка"');
  for (const [tab, hint] of [
    ['Письмо', 'Что было в письме'],
    ['Сообщение', 'Что решили в переписке'],
    ['Примечание', 'Написать примечание…'],
  ]) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    await field.click();
    await expect.poll(shownHint).toBe(`"${hint}"`);
  }
});

test('«Сбросить» очищает условия и поиск, окно остаётся; строка поиска открывает фильтр почти до суммы', async ({
  page,
  api,
}) => {
  const [first] = await api.stages();
  const key = uniqueName('Сброс');
  await api.createDeal(`${key} А`, first.id);
  await page.goto('/');
  const bar = page.locator('.top-search');
  const total = page.locator('.total-label');
  await expect(card(page, `${key} А`)).toBeVisible(); // доска и сумма загружены — ширины больше не меняются
  const [barBox, totalBox] = [await bar.boundingBox(), await total.boundingBox()];
  expect(totalBox.x - (barBox.x + barBox.width)).toBeLessThan(40);
  await page.mouse.click(barBox.x + barBox.width - 10, barBox.y + barBox.height / 2);
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await expect(panel).toBeVisible();

  await panel.getByLabel('Название сделки', { exact: true }).fill(key);
  await expect(page.locator('.search-chips')).toContainText(`Название: ${key}`);
  await panel.getByRole('button', { name: 'Сбросить', exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.locator('.search-chips')).toHaveCount(0);
  await expect(panel.getByLabel('Название сделки', { exact: true })).toHaveValue('');
  await panel.getByRole('button', { name: 'Готово', exact: true }).click();
  await expect(panel).toHaveCount(0);
});

test('«Причины отказа»: «N сделок» раскрывает список ссылок, ссылка открывает сделку', async ({ page }) => {
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Руководителю продаж' }).click();
  const panel = page.locator('.rep-panel', { has: page.getByRole('heading', { name: 'Причины отказа' }) });
  const toggle = panel.locator('.rep-reason-toggle').first();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const link = panel.locator('.rep-reason-deals li .rep-link').first();
  await expect(link).toBeVisible();
  const name = (await link.textContent()).trim();
  await link.click();
  await expect(page).toHaveURL(/\/deals\/\d+/);
  await expect(page.getByRole('heading', { name, exact: true }).first()).toBeVisible();
});

test('графики: цифра по щелчку на полоску, повторный щелчок убирает', async ({ page }) => {
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Руководителю продаж' }).click();
  const bar = page.locator('.rep-reason-bar').first();
  await bar.scrollIntoViewIfNeeded();
  const tip = page.locator('.chart-tip');
  await bar.hover();
  await expect(tip).toBeHidden(); // наведение только подсвечивает
  await bar.click();
  await expect(tip).toBeVisible();
  await expect(tip.locator('b')).toHaveText(/\d/);
  await bar.click();
  await expect(tip).toBeHidden();
});

test('отчёт: щелчок по цифре воронки — панель сделок, «Открыть списком» — список с плашкой «Из отчёта»', async ({
  page,
}) => {
  // число приходит с отчётом, список за ним — отдельным запросом; соседние тесты в это время добавляют сделки —
  // расхождение из-за них: повторить с новой загрузкой отчёта
  const panel = page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' });
  let count = 0;
  await expect(async () => {
    await page.goto('/reports');
    await page.getByRole('tab', { name: 'Руководителю продаж' }).click();
    const num = page.locator('.rep-funnel .rep-drill-num').first();
    count = Number((await num.textContent()).replace(/\D/g, ''));
    await num.click();
    await expect(panel.locator('.rep-drill-title span')).toContainText(String(count), { timeout: 3000 });
  }).toPass({ timeout: 30000 });
  await expect(panel.getByRole('button', { name: 'Скопировать ссылку' })).toBeVisible();
  await panel.getByRole('button', { name: 'Открыть списком' }).click();
  await expect(page).toHaveURL(/\/deals\/all/);
  await expect(page.locator('.search-chips')).toContainText(`Из отчёта`);
  await expect(page.locator('.search-chips')).toContainText(`— ${count}`);
});

test('вкладка «Встреча» после «Пинга»: встреча ставится без текста', async ({ page, api }) => {
  const deal = await openDeal(page, api, 'Встреча без текста');
  const tabs = await page.locator('.deal-compose [role="tab"]').allTextContents();
  expect(tabs.slice(tabs.indexOf('Пинг'), tabs.indexOf('Пинг') + 2)).toEqual(['Пинг', 'Встреча']);
  await page.getByRole('tab', { name: 'Встреча', exact: true }).click();
  await expect(page.locator('.deal-compose .rich-editable')).toHaveAttribute('data-placeholder', 'Можно без текста');
  await page.locator('form.deal-compose').getByRole('button', { name: 'Поставить', exact: true }).click();
  await expect
    .poll(async () => (await api.deal(deal.id)).tasks.map(t => [t.task_type, t.title]))
    .toEqual([['Встреча', '']]);
});

test('плашка с цифрой на воронке — ссылка на тот же список сделок', async ({ page }) => {
  // число на воронке приходит с отчётом, список за ним — отдельным запросом позже; соседние тесты в это время
  // добавляют сделки в ту же воронку. Расхождение из-за них — повторить с новой загрузкой отчёта
  await expect(async () => {
    await page.goto('/reports');
    await page.getByRole('tab', { name: 'Руководителю продаж' }).click();
    const row = page.locator('.rep-fun-row').first();
    const count = Number(((await row.locator('.rep-drill-num').first().textContent()) || '').replace(/\D/g, ''));
    await row.locator('.rep-fun-bar').click();
    const tip = page.locator('.chart-tip');
    await expect(tip).toContainText('Показать сделки');
    await tip.click();
    const panel = page.getByRole('dialog', { name: 'Сделки за цифрой отчёта' });
    await expect(panel.locator('.rep-drill-title span')).toContainText(String(count), { timeout: 3000 });
  }).toPass({ timeout: 30000 });
});

test('цвет тега: новый тег сразу предлагает палитру, цвет виден полоской в сделке и на доске', async ({
  page,
  api,
}) => {
  const [stage] = await api.stages();
  const name = uniqueName('Цветной тег');
  const deal = await api.createDeal(name, stage.id);
  await page.goto(`/deals/${deal.id}`);
  const tag = uniqueName('горячий').replace(/\s/g, '-');
  await page.getByRole('button', { name: 'Добавить тег' }).first().click();
  await page.getByRole('textbox', { name: 'Новый тег' }).fill(tag);
  await page.getByRole('textbox', { name: 'Новый тег' }).press('Enter');
  const picker = page.getByRole('dialog', { name: `Цвет тега «${tag}»` });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: 'Цвет #f08c2e' }).click();
  const chip = page.locator('.deal-tag', { hasText: tag }).first();
  await expect(chip).toHaveClass(/has-color/);
  await expect.poll(async () => (await api.get('/api/tag-colors'))[tag.toLowerCase()]).toBe('#f08c2e');
  await page.goto(`/deals?pipeline=${stage.pipeline_id}`);
  await expect(page.locator('.card-tag', { hasText: tag }).first()).toHaveClass(/has-color/);
});

test('цвет этапа в настройке воронки: толстая линия, палитра по щелчку', async ({ page, api }) => {
  const [stage] = await api.stages();
  await page.goto(`/deals?pipeline=${stage.pipeline_id}`);
  await page.getByRole('button', { name: 'НАСТРОИТЬ' }).click();
  const line = page.getByRole('button', { name: `Цвет этапа ${stage.name}` });
  await expect(line).toHaveAttribute('data-tip', /нажмите, чтобы сменить/);
  await line.click();
  const picker = page.getByRole('dialog', { name: `Цвет этапа «${stage.name}»` });
  await picker.getByRole('button', { name: 'Цвет #3d7be0' }).click();
  await expect.poll(async () => (await api.stages()).find(s => s.id === stage.id).color).toBe('#3d7be0');
  await api.patch(`/api/stages/${stage.id}`, { name: stage.name, color: stage.color });
});

test('теги в карточке доски: своей строкой, «ещё N» раскрывает все и не открывает сделку', async ({ page, api }) => {
  const [stage] = await api.stages();
  const name = uniqueName('Много тегов');
  const tags = [
    'КРЕДО',
    'E-commerce',
    'Teamly - Волна1',
    'DiContext-Волна1',
    'написали в ЛС',
    'Атвинта-школы',
    'из Атланты Сити',
  ];
  await api.createDeal(name, stage.id, { tags: tags.join(', ') });
  await page.goto(`/deals?pipeline=${stage.pipeline_id}`);
  const card = page.locator('[data-board-item]', { hasText: name });
  await expect(card.locator('.card-tag')).toHaveCount(4);
  const more = card.getByRole('button', { name: 'ещё 3' });
  await more.click();
  await expect(card.locator('.card-tag')).toHaveCount(7);
  await expect(page).toHaveURL(/\/deals\?pipeline=/); // сделка не открылась
  await card.getByRole('button', { name: 'свернуть' }).click();
  await expect(card.locator('.card-tag')).toHaveCount(4);
  const box = await page.locator('.column').first().boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(299);
});

// Начали набирать в строке поиска — окно фильтра закрывается, выбранное в нём остаётся
test('набор в строке поиска закрывает окно фильтра, условия из окна применены', async ({ page, api }) => {
  const [first] = await api.stages();
  const key = uniqueName('Набор');
  await api.createDeal(`${key} А`, first.id);
  await page.goto('/');
  await expect(card(page, `${key} А`)).toBeVisible();
  await page.getByLabel('Поиск и фильтр').click();
  const panel = page.getByRole('region', { name: 'Фильтр сделок' });
  await expect(panel).toBeVisible();
  await panel.getByLabel('Название сделки', { exact: true }).fill(key);
  await page.getByLabel('Поиск и фильтр').pressSequentially('А');
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.search-chips')).toContainText(`Название: ${key}`);
  await expect(page.getByLabel('Поиск и фильтр')).toHaveValue('А');
});
