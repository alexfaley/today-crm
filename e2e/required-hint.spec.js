// Обязательные поля: пустое поле обычное; нажали «Сохранить» — розовая рамка и подсказка.
// Блок задач у формы сворачивается, как только курсор встал в поле записи.
import { test, expect, uniqueName, uniquePhone } from './fixtures.js';
import { WIDE } from './board.js';

const tokens = page =>
  page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    const probe = document.createElement('i');
    document.body.append(probe);
    const color = name => {
      probe.style.color = css.getPropertyValue(name).trim();
      return getComputedStyle(probe).color;
    };
    const out = { line: color('--danger-line'), text: color('--danger') };
    probe.remove();
    return out;
  });

test('новый контакт: поля обычные, розовые только после «Создать» без единого поля контакта', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Обязательные'), first.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.deal-contacts-head').getByRole('button', { name: 'Добавить' }).click();
  const form = page.getByRole('form', { name: 'Новый контакт' });
  const name = form.getByRole('textbox', { name: 'Имя нового контакта' }),
    last = form.getByRole('textbox', { name: 'Фамилия нового контакта' }),
    mobile = form.getByRole('textbox', { name: 'Мобильный телефон нового контакта' });
  const pink = await tokens(page);
  await expect(name).toHaveAttribute('placeholder', 'Имя');
  await expect(last).not.toHaveCSS('border-top-color', pink.line);
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toBeVisible();
  for (const field of [name, last, mobile]) await expect(field).toHaveCSS('border-top-color', pink.line);
  await expect(last).toHaveAttribute('placeholder', 'Фамилия');
  await expect(form.getByRole('alert')).toHaveText('Заполните хотя бы одно поле контакта');
  expect(await last.evaluate(el => getComputedStyle(el, '::placeholder').color)).toBe(pink.text);
  expect(await last.evaluate(el => getComputedStyle(el, '::placeholder').fontWeight)).toBe('400');
  await page.locator('.deal-contact-new').screenshot({ path: 'test-results/required-contact.png' });
  // заполнили телефон — отметки сняты со всей группы, контакт создаётся и называется телефоном
  const typed = uniquePhone();
  await mobile.pressSequentially(typed.digits);
  await expect(last).not.toHaveCSS('border-top-color', pink.line);
  await expect(form.getByRole('alert')).toHaveCount(0);
  await form.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(form).toHaveCount(0);
  expect((await api.deal(deal.id)).contacts.some(c => c.name === typed.shown)).toBe(true);
});

test('форма записи: «Поставить» без текста — поле розовое, с текстом уходит', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Пустая задача'), first.id);
  await page.goto(`/deals/${deal.id}`);
  const form = page.locator('form.deal-compose');
  await form.locator('.deal-compose-line-type').click();
  await page.getByRole('menuitemradio', { name: 'Задача' }).click();
  const text = form.locator('[contenteditable]').first();
  await expect(text).not.toHaveClass(/is-missing/);
  await form.getByRole('button', { name: 'Поставить' }).click();
  await expect(text).toHaveClass(/is-missing/);
  await expect(text).toHaveAttribute('data-placeholder', 'Обязательное поле');
  await form.screenshot({ path: 'test-results/required-composer.png' });
  await text.click();
  await text.pressSequentially('позвонить');
  await expect(text).not.toHaveClass(/is-missing/);
});

test('новая сделка: название — номер будущей сделки; быстрое добавление наверху «Входящих»', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/');
  await page.getByRole('button', { name: 'НОВАЯ СДЕЛКА' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новая сделка' });
  const title = dialog.getByLabel('Название сделки');
  // поле пустое, серая подсказка — номер будущей сделки «#N» (другие тесты тоже создают сделки — сверяем с итогом)
  await expect(title).toHaveValue('');
  await expect(title).toHaveAttribute('placeholder', /^#\d+$/);
  const mark = uniqueName('номер');
  await dialog.getByLabel('Описание').fill(mark);
  await dialog.getByRole('button', { name: 'Создать сделку' }).click();
  // под нагрузкой параллельных тестов создание и поиск идут дольше обычного — ждём до 15 с
  await expect(dialog).toHaveCount(0, { timeout: 15000 });
  await expect
    .poll(
      async () => {
        const [made] = await api.get('/api/deals?pipeline_id=all&q=' + encodeURIComponent(mark));
        return made ? made.name === `#${made.id}` : null;
      },
      { timeout: 15000 },
    )
    .toBe(true);
  await page.goto('/');
  const inbox = page.locator('.inbox-column');
  await inbox.getByRole('button', { name: 'Быстрое добавление' }).click();
  await expect(inbox.locator('.quick-deal-form')).toBeVisible();
});

test('задачи у формы сворачиваются, как только курсор в поле записи', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const deal = await api.createDeal(uniqueName('Курсор'), first.id);
  const day = n => new Date(Date.now() + n * 86400000).toISOString();
  await api.post('/api/tasks', { title: 'Просрочена', deal_id: deal.id, due_at: day(-2) });
  await api.post('/api/tasks', { title: 'Позвонить', deal_id: deal.id, due_at: day(3) });
  await page.goto(`/deals/${deal.id}`);
  const box = page.locator('.deal-open-tasks-box');
  await expect(box).not.toHaveClass(/is-folded/);
  await page.locator('.deal-compose-line-type').click();
  await page.getByRole('menuitemradio', { name: 'Задача' }).click();
  await expect(page.locator('form.deal-compose [contenteditable]').first()).toBeFocused();
  await expect(box).toHaveClass(/is-folded/);
  // кнопки формы не раскрывают задачи; уход из формы — раскрывает
  await page.locator('.timeline-head').click();
  await expect(box).not.toHaveClass(/is-folded/);
});

test('быстрое добавление: пустую сделку не добавить, хватит одного поля контакта', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  await page.goto('/');
  const inbox = page.locator('.inbox-column');
  await inbox.getByRole('button', { name: 'Быстрое добавление' }).click();
  const form = inbox.locator('.quick-deal-form');
  await expect(form.getByLabel('Название', { exact: true })).toHaveAttribute('placeholder', /^#\d+$/);
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(form.getByRole('alert')).toHaveText('Заполните хотя бы одно поле контакта');
  await expect(form.getByLabel('Контакт: Имя')).toHaveClass(/is-missing/);
  const mark = uniqueName('Быстрый');
  await form.getByLabel('Контакт: Имя').fill(mark);
  await expect(form.getByRole('alert')).toHaveCount(0);
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(form).toHaveCount(0);
  const contacts = await api.get('/api/contacts?q=' + encodeURIComponent(mark));
  expect(contacts.length).toBe(1);
});

test('быстрое добавление: этап воронки вторым полем, сделка встаёт в выбранный этап', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const stages = await api.stages();
  await page.goto('/');
  const inbox = page.locator('.inbox-column');
  await inbox.getByRole('button', { name: 'Быстрое добавление' }).click();
  const form = inbox.locator('.quick-deal-form');
  const stage = form.getByRole('button', { name: 'Этап' });
  await expect(stage).toContainText(stages[0].name);
  await stage.click();
  await page.getByRole('option', { name: stages[1].name }).click();
  const mark = uniqueName('Этап');
  await form.getByLabel('Контакт: Имя').fill(mark);
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(form).toHaveCount(0);
  const [made] = await api.get('/api/deals?pipeline_id=all&q=' + encodeURIComponent(mark));
  expect(made.stage_id).toBe(stages[1].id);
});

test('контакт в сделке: поля по порядку, «+ поле» строкой, новое поле сразу видно', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const mobile = uniquePhone();
  // номер без маски, как в старых записях: «+7 900 5767079»
  const contact = await api.post('/api/contacts', {
    name: uniqueName('Поля контакта'),
    phone: `+7 ${mobile.digits.slice(0, 3)} ${mobile.digits.slice(3)}`,
  });
  const deal = await api.createDeal(uniqueName('Поля'), first.id, { contact_id: contact.id });
  await page.goto(`/deals/${deal.id}`);
  const box = page.locator('.deal-contact').first();
  // старый номер без маски показан по маске
  await expect(box).toContainText(mobile.shown);
  const labels = () => box.locator('.deal-contact-edit .deal-inline-label').allTextContents();
  expect(await labels()).toEqual(['Компания', 'Мобильный', 'Email']);
  await box.getByRole('button', { name: /^ещё \d+$/ }).click();
  expect((await labels()).slice(0, 9)).toEqual([
    'Имя',
    'Фамилия',
    'Компания',
    'Мобильный',
    'Рабочий',
    'Email',
    'Почта 2',
    'Почта 3',
    'Должность',
  ]);
  await box.getByRole('button', { name: 'скрыть пустые' }).click();
  // «+ поле»: строка с названием и типом; Esc закрывает, ✓ добавляет — новое пустое поле раскрыто
  await box.getByRole('button', { name: 'поле', exact: true }).click();
  const row = box.locator('form.field-add-row');
  await expect(row).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row).toHaveCount(0);
  await box.getByRole('button', { name: 'поле', exact: true }).click();
  const name = uniqueName('VK');
  await row.getByRole('textbox').fill(name);
  await row.getByRole('button', { name: 'Добавить поле' }).click();
  await expect(row).toHaveCount(0);
  await expect(box.locator('.deal-contact-edit')).toContainText(name);
});

test('новое поле «Список»: варианты в окошках, «Только из API» — поле не правится', async ({ page, api }) => {
  await page.setViewportSize(WIDE);
  const [first] = await api.stages();
  const contact = await api.post('/api/contacts', { name: uniqueName('Список полей') });
  const deal = await api.createDeal(uniqueName('Список'), first.id, { contact_id: contact.id });
  await page.goto(`/deals/${deal.id}`);
  const box = page.locator('.deal-contact').first();
  await box.getByRole('button', { name: 'поле', exact: true }).click();
  const row = box.locator('form.field-add-row');
  const name = uniqueName('Канал');
  await row.getByRole('textbox', { name: /Название нового поля/ }).fill(name);
  await row.getByRole('button', { name: 'Тип поля' }).click();
  await page.getByRole('option', { name: 'Список' }).click();
  // пустые варианты — после ✓ подсвечены, поле не создано
  await row.getByRole('button', { name: 'Добавить поле' }).click();
  await expect(row.getByRole('textbox', { name: 'Вариант 1' })).toHaveClass(/is-missing/);
  await row.getByRole('textbox', { name: 'Вариант 1' }).fill('Telegram');
  await row.getByRole('textbox', { name: 'Вариант 2' }).fill('Почта');
  await row.getByRole('button', { name: 'вариант', exact: true }).click();
  await row.getByRole('textbox', { name: 'Вариант 3' }).fill('Звонок');
  await row.getByRole('button', { name: 'Убрать вариант 2' }).click();
  await row.getByRole('button', { name: 'Добавить поле' }).click();
  await expect(row).toHaveCount(0);
  const field = (await api.get('/api/custom-fields?entity_type=contact')).find(f => f.name === name);
  expect(field.field_type).toBe('select');
  expect(JSON.parse(field.options_json)).toEqual(['Telegram', 'Звонок']);
  expect(field.api_only).toBe(0);

  // «Только из API»: значение в интерфейсе не правится, сервер правку отклоняет
  await box.getByRole('button', { name: 'поле', exact: true }).click();
  const apiName = uniqueName('Из API');
  await row.getByRole('textbox', { name: /Название нового поля/ }).fill(apiName);
  await row.getByRole('checkbox', { name: 'Только из API' }).check();
  await row.getByRole('button', { name: 'Добавить поле' }).click();
  await expect(row).toHaveCount(0);
  const apiField = (await api.get('/api/custom-fields?entity_type=contact')).find(f => f.name === apiName);
  expect(apiField.api_only).toBe(1);
  await expect(box.locator('.custom-field-api')).toHaveCount(1);
  const response = await page.request.put(`/api/custom-fields/${apiField.id}/values/${contact.id}`, {
    data: { value: 'руками' },
  });
  expect(response.status()).toBe(403);
});
