import { mockTelegram } from './telegram-fixture.js';
import { test, expect } from './fixtures.js';
test.beforeEach(async ({ page }) => {
  await page.route('**/api/me', async route => {
    const response = await route.fetch();
    const me = await response.json();
    await route.fulfill({ response, json: { ...me, telegram_portal: true, theme: 'graphite' } });
  });
});

test('Telegram: карусель, поиск по всем страницам, выбор для каждого аккаунта и возврат ко всем чатам', async ({
  page,
}) => {
  const accounts = ['Артём', 'Отдел продаж', 'Поддержка'].map((name, i) => ({
    account: String(i + 1),
    channel: 'tg_personal_' + (i + 1),
    label: 'Telegram · ' + name,
    status: 'online',
    ...(i ? { selectedCount: 0 } : {}),
  }));
  const saved = [null, null, [], []];
  await page.route('**/telegram/', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { bot: { accounts: [] }, personal: { accounts, available: true, connected: true } },
      });
    const { action, account, cursor, policy, peers } = Object.fromEntries(
      new URLSearchParams(route.request().postData()),
    );
    if (action === 'dialogs')
      return route.fulfill({
        json:
          cursor === 'new'
            ? {
                cursor: account,
                more: true,
                selected: saved[account],
                items: [
                  { id: '123', name: 'Иван Петров', username: 'ivan_test' },
                  { id: '222', name: 'Анна Орлова', username: 'anna_test' },
                  { id: '333', name: 'Дмитрий Соколов', username: '' },
                ],
              }
            : { cursor: account, more: false, items: [{ id: '3333', name: '<Ирина>', username: 'irina_test' }] },
      });
    expect(action).toBe('filter');
    expect(cursor).toBe(account);
    saved[account] = policy === 'all' ? null : peers.split(',').filter(Boolean);
    return route.fulfill({ json: { selectedCount: saved[account]?.length ?? null } });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.setViewportSize({ width: 1060, height: 940 });
  await page.goto('/settings#telegram');
  await expect(page.getByRole('heading', { name: 'Артём' })).toBeVisible();
  if (process.env.TG_SHOTS) await page.screenshot({ scale: 'css', path: process.env.TG_SHOTS + '/accounts.png' });
  await button('Выбрать чаты').click();
  await page.getByRole('radio', { name: 'Только выбранные' }).check();
  await page.getByRole('checkbox', { name: /Иван Петров/ }).check();
  if (process.env.TG_SHOTS)
    await page.screenshot({ scale: 'css', path: process.env.TG_SHOTS + '/select.png', fullPage: true });
  await page.locator('.tg-settings').getByRole('searchbox').fill('@IRINA');
  await page.getByRole('checkbox', { name: /<Ирина>/ }).check();
  await expect(page.getByRole('checkbox', { name: /Иван Петров/ })).toHaveCount(0);
  await button('Сохранить').click();
  await expect(page.getByText('Настройки сохранены')).toBeVisible();
  expect(saved[1]).toEqual(['123', '3333']);
  await page.setViewportSize({ width: 360, height: 800 });
  await button('Следующий аккаунт').click();
  await expect(page.getByRole('heading', { name: 'Отдел продаж' })).toBeInViewport();
  await expect(page.getByRole('link', { name: 'Открыть диалоги' })).toHaveAttribute(
    'href',
    '/chats?channel=tg_personal_2',
  );
  await button('Выбрать чаты').click();
  await page.getByRole('checkbox', { name: /Анна Орлова/ }).check();
  await expect(page.getByRole('checkbox', { name: /Иван Петров/ })).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  if (process.env.TG_SHOTS)
    await page.screenshot({ scale: 'css', path: process.env.TG_SHOTS + '/mobile.png', fullPage: true });
  await button('Сохранить').click();
  await expect(page.getByRole('article').getByText('Настройки сохранены')).toBeVisible();
  expect(saved[2]).toEqual(['222']);
  await button('Предыдущий аккаунт').click();
  await expect(page.getByRole('heading', { name: 'Артём' })).toBeInViewport();
  await button('Выбрать чаты').click();
  await expect(page.getByRole('checkbox', { name: /Иван Петров/ })).toBeChecked();
  await page.getByRole('radio', { name: 'Все личные чаты' }).check();
  await button('Сохранить').click();
  await expect(page.getByRole('article').getByText('Настройки сохранены')).toBeVisible();
  expect(saved[1]).toBeNull();
  expect(saved[2]).toEqual(['222']);
  await page.getByText('Добавить аккаунт', { exact: true }).first().click();
  await expect(page.getByRole('radio', { name: 'Только выбранные' })).toBeChecked();
  await page.getByRole('radio', { name: 'Все личные чаты' }).check();
});

test('Настройки Telegram: ранее выбранные чаты, пакетная загрузка, повтор только после ошибки', async ({ page }) => {
  const history = [];
  await page.route('**/telegram/', route => {
    const req = route.request();
    if (req.method() === 'GET') {
      if (req.headers()['x-telegram-view'] === 'settings')
        return route.fulfill({
          json: {
            bot: {},
            personal: {
              available: true,
              accounts: [
                {
                  account: '1',
                  label: 'Telegram · Артём',
                  channel: 'tg_personal_1',
                  selectedCount: 2,
                  status: 'online',
                },
              ],
            },
          },
        });
      expect(req.headers()['x-telegram-view']).toBe('selected');
      return route.fulfill({
        json: [
          {
            account: '1',
            label: 'Telegram · Артём',
            channel: 'tg_personal_1',
            chats: [
              { id: '123', name: 'Иван Петров', username: 'ivan_test' },
              { id: '456', name: 'Анна Орлова', username: '' },
            ],
          },
        ],
      });
    }
    const fields = Object.fromEntries(new URLSearchParams(req.postData()));
    expect(fields).toMatchObject({ account: '1', action: 'history', consent: '1' });
    history.push(fields.peer);
    if (history.length === 2) return route.fulfill({ status: 400, json: { error: 'Временная ошибка' } });
    return route.fulfill({ json: { count: 5 } });
  });
  await page.goto('/settings#telegram');
  const selection = page.locator('.tg-history');
  await selection.getByRole('button', { name: 'Загрузить историю выбранных чатов' }).click();
  await expect(selection.getByText('Анна Орлова')).toBeVisible();
  expect(history).toEqual([]);
  await selection.getByLabel('Выбрать все').check();
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/batch.png', scale: 'css' });
  await selection.getByText('Загрузить историю · 2').click();
  await expect(selection.getByText('Временная ошибка')).toBeVisible();
  await selection.getByText('Загрузить историю · 1').click();
  await expect(selection.getByText('Готово')).toHaveCount(2);
  expect(history).toEqual(['123', '456', '456']);
});

test('Telegram: подключение, код и повторный вход остаются в настройках CRM', async ({ page }) => {
  const steps = [];
  let personal = { available: true, accounts: [] };
  await page.route('**/telegram/', route => {
    const req = route.request();
    expect(req.headers()['x-telegram-view']).toBe('settings');
    if (req.method() === 'GET') return route.fulfill({ json: { personal, bot: { accounts: [] } } });
    const fields = Object.fromEntries(new URLSearchParams(req.postData()));
    steps.push(fields.action);
    if (fields.action === 'personal') {
      expect(fields).toMatchObject({ policy: 'selected', phone: '+79000000000', consent: '1' });
      personal = { pending: true, phone: true, code: true };
    } else if (fields.action === 'code') {
      personal = { pending: true, password: true };
    } else {
      personal = {
        available: true,
        full: true,
        accounts: [{ account: '1', label: '<test>', status: 'reauth', channel: 'tg_personal_1' }],
      };
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/settings#telegram');
  const panel = page.locator('.tg-settings');
  await panel.getByLabel('Номер телефона').fill('+79000000000');
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: 'Подключить', exact: true }).click();
  await panel.getByLabel('Код из Telegram').fill('12345');
  await panel.getByRole('button', { name: 'Продолжить' }).click();
  await panel.getByLabel('Облачный пароль Telegram').fill('temporary');
  await panel.getByRole('button', { name: 'Продолжить' }).click();
  await expect(panel.getByText('Нужен повторный вход')).toBeVisible();
  await expect(panel.getByText('<test>')).toBeVisible();
  await expect(panel.locator('input[name=phone]')).toHaveCount(0);
  await expect(page).toHaveURL(/settings#telegram$/);
  expect(steps).toEqual(['personal', 'code', 'password']);
});

test('Все личные чаты: разовый выбор и индикатор загрузки без изменения синхронизации', async ({ page }) => {
  const sent = [];
  let release;
  const wait = new Promise(resolve => {
    release = resolve;
  });
  await page.route('**/telegram/', async route => {
    const req = route.request();
    if (req.method() === 'GET')
      return route.fulfill({
        json: {
          bot: {},
          personal: {
            available: true,
            accounts: [{ account: '1', label: 'Telegram · Тест', channel: 'tg_personal_1', status: 'online' }],
          },
        },
      });
    const body = Object.fromEntries(new URLSearchParams(req.postData()));
    sent.push(body);
    if (body.action === 'historyList') {
      await wait;
      return route.fulfill({
        json: {
          cursor: 'token',
          more: false,
          items: [
            { id: '25', name: 'Иван', username: '' },
            { id: '26', name: 'Ольга', username: 'olga_test' },
          ],
        },
      });
    }
    return route.fulfill({ json: { count: 15 } });
  });
  await page.goto('/settings#telegram');
  const box = page.locator('.tg-history');
  await box.getByRole('button', { name: /Выбрать чаты для загрузки/ }).click();
  await expect(box.getByText('Загружаем чаты Telegram…')).toBeVisible();
  expect(sent).toEqual([{ action: 'historyList', account: '1', cursor: 'new' }]);
  release();
  await box.getByLabel('Поиск чатов').fill('олЬга');
  await box.getByLabel('Выбрать показанные').check();
  await box.getByText('Загрузить историю · 1').click();
  await expect(box.getByText('Готово')).toBeVisible();
  expect(sent.slice(1)).toEqual([{ action: 'history', account: '1', peer: '26', cursor: 'token', consent: '1' }]);
});

test('Через API можно подключить несколько рабочих аккаунтов и ботов и выбирать чаты независимо', async ({ page }) => {
  await mockTelegram(page);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto('/settings#telegram');
  await expect(page.getByText('1 из 4')).toBeVisible();
  await expect(page.getByText('1 из 2')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Открыть диалоги' })).toHaveCount(2);
  if (process.env.TG_SHOTS) await page.screenshot({ scale: 'css', path: process.env.TG_SHOTS + '/demo.png' });
  await button('Выбрать чаты').click();
  await page.getByRole('radio', { name: 'Только выбранные' }).check();
  await page.locator('.tg-settings').getByRole('searchbox').fill('Илья');
  await page.getByRole('checkbox', { name: /Илья Ветров/ }).check();
  await button('Сохранить').click();
  await expect(page.getByRole('article').getByText('Выбрано чатов · 1')).toBeVisible();
  await page.getByRole('button', { name: /Загрузить историю выбранных/ }).click();
  await page.getByRole('checkbox', { name: 'Выбрать все' }).check();
  await button('Загрузить историю · 1').click();
  await expect(page.getByText('Готово', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 800 });
  const next = button('Следующий аккаунт');
  await next.first().click();
  await expect(page.getByRole('heading', { name: 'Максим · Поддержка' })).toBeInViewport();
  await button('Выбрать чаты').click();
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(3);
  await expect(page.getByRole('checkbox', { name: /Илья Ветров/ })).not.toBeChecked();
  await button('Отмена').click();
  await next.first().click();
  await expect(page.getByRole('article').getByText('Нет связи')).toBeVisible();
  await next.first().click();
  await expect(page.getByRole('article').getByText('Нужен повторный вход')).toBeVisible();
  await next.last().click();
  await expect(page.getByRole('heading', { name: 'Отзывы · Бот' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  if (process.env.TG_SHOTS) await page.screenshot({ scale: 'css', path: process.env.TG_SHOTS + '/demo-mobile.png' });
  await page.reload();
  await expect(page.getByRole('article').getByText('Все личные чаты')).toBeVisible();
});
test('Диалоги шести аккаунтов сохраняют цвета и фильтры', async ({ page }) => {
  await mockTelegram(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/chats');
  const accounts = page.getByRole('group', { name: 'Аккаунт мессенджера' });
  const rows = page.locator('.dialogs-row');
  await expect(page.locator('.dialogs-filters select')).toHaveCount(0);
  await expect(accounts.locator('.dialog-account')).toHaveCount(7);
  await expect(rows).toHaveCount(6);
  await rows.first().click();
  await expect(page.locator('.dialogs-chat .comms-bubble')).toHaveCount(3);
  const identity = page.locator('.dialog-identity');
  await expect(identity).toContainText('Алина');
  const color = locator => locator.evaluate(el => getComputedStyle(el).backgroundColor);
  const firstColor = await color(accounts.getByRole('button', { name: /Алина/ }).locator('.dialog-avatar'));
  expect(await color(identity.locator('.dialog-avatar'))).toBe(firstColor);
  expect(await color(rows.first().locator('.dialogs-row-meta i'))).toBe(firstColor);
  const colors = await accounts
    .locator('.dialog-account-track .dialog-avatar')
    .evaluateAll(elements => elements.map(el => getComputedStyle(el).backgroundColor));
  expect(new Set(colors).size).toBe(6);
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/demo-chats.png', scale: 'css' });
  await accounts.getByRole('button', { name: 'Следующий аккаунт' }).click();
  const bot = accounts.getByRole('button', { name: /Отзывы · Бот/ });
  await expect(bot).toBeInViewport();
  await bot.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Отзывы · Бот');
  await bot.press('Home');
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(6);
  await accounts.getByRole('button', { name: 'Предыдущий аккаунт' }).click();
  await accounts.getByRole('button', { name: /Максим/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Максим');
  await rows.first().click();
  await expect(identity).toContainText('Максим');
  expect(await color(identity.locator('.dialog-avatar'))).toBe(colors[1]);
  if (process.env.TG_SHOTS)
    await page.screenshot({ path: process.env.TG_SHOTS + '/demo-chats-second.png', scale: 'css' });
  await accounts.getByRole('button', { name: 'Все аккаунты' }).click();
  await expect(rows).toHaveCount(6);
  await page.getByRole('tab', { name: 'Без ответа' }).click();
  await expect(rows).toHaveCount(4);
  await page.getByRole('link', { name: 'Настроить Telegram' }).click();
  await expect(page.locator('.tg-settings')).toBeVisible();
  await page.locator('.tg-settings article').getByRole('link', { name: 'Открыть диалоги' }).first().click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Алина');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await expect(accounts.getByRole('button', { name: /Алина/, pressed: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  if (process.env.TG_SHOTS)
    await page.screenshot({ path: process.env.TG_SHOTS + '/demo-chats-mobile.png', scale: 'css' });
});

test('Выбрать все догружает страницы. Пока Telegram занят, индикатор остаётся, запрос повторяется с тем же курсором', async ({
  page,
}) => {
  const sent = [];
  const busy = { status: 400, json: { error: 'Дождитесь завершения предыдущей операции.' } };
  let release;
  const wait = new Promise(resolve => {
    release = resolve;
  });
  let blocked = true;
  await page.route('**/telegram/', async route => {
    const req = route.request();
    if (req.method() === 'GET')
      return route.fulfill({
        json: {
          personal: { accounts: [{ account: '1', label: 'Telegram · Пример', status: 'online' }] },
          bot: { accounts: [] },
        },
      });
    const body = Object.fromEntries(new URLSearchParams(req.postData()));
    sent.push(body);
    if (body.action === 'history') return route.fulfill({ json: { count: 15 } });
    if (body.action === 'filter') return route.fulfill({ json: { selectedCount: 2 } });
    if (body.cursor === 'token' && blocked) {
      blocked = false;
      return route.fulfill(busy);
    }
    if (body.cursor === 'token') await wait;
    return route.fulfill({
      json: {
        cursor: 'token',
        more: body.cursor === 'new',
        items:
          body.cursor === 'new'
            ? [{ id: '25', name: 'Иван', username: '' }]
            : [{ id: '26', name: 'Ольга', username: '' }],
      },
    });
  });
  await page.goto('/settings#telegram');
  const box = page.locator('.tg-history');
  await box.getByRole('button', { name: /Выбрать чаты для загрузки/ }).click();
  await box.getByLabel('Выбрать все').check();
  await expect.poll(() => sent.length).toBe(3);
  await expect(box.getByRole('status')).toContainText('Загружаем чаты Telegram…');
  await expect(box.getByRole('alert')).toHaveCount(0);
  expect(sent[1]).toEqual(sent[2]);
  expect(sent[2].cursor).toBe('token');
  release();
  await expect(box.getByRole('button', { name: 'Загрузить историю · 2' })).toBeEnabled();
  await box.getByLabel('Выбрать все').uncheck();
  await expect(box.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await box.getByLabel('Выбрать все').check();
  await box.getByRole('button', { name: 'Загрузить историю · 2' }).click();
  await expect(box.getByText('Готово')).toHaveCount(2);
  expect(sent.filter(b => b.action === 'history').map(b => b.peer)).toEqual(['25', '26']);
  await page.getByRole('button', { name: 'Выбрать чаты', exact: true }).click();
  await page.getByRole('radio', { name: 'Только выбранные' }).check();
  await page.getByLabel('Выбрать все').check();
  await expect(page.getByText('Выбрано чатов · 2')).toBeVisible();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByText('Настройки сохранены')).toBeVisible();
  expect(sent.at(-1)).toMatchObject({ action: 'filter', peers: '25,26' });
});

test('Рабочий аккаунт: выбор групп отдельно от личных чатов, история по выбранным группам', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 850 });
  await mockTelegram(page);
  await page.goto('/settings#telegram');
  await expect(page.getByRole('heading', { name: 'Рабочие аккаунты' })).toBeVisible();
  const accounts = page.locator('.tg-settings .settings-card').first();
  const button = name => accounts.getByRole('button', { name, exact: true });
  await button('Выбрать группы').click();
  await expect(accounts.getByText('Группы Telegram', { exact: true })).toBeVisible();
  await expect(accounts.getByRole('radio')).toHaveCount(0);
  await accounts.getByLabel('Поиск чатов').fill('Маяк');
  await accounts.getByRole('checkbox', { name: /Проект/ }).check();
  await accounts.getByLabel('Поиск чатов').clear();
  if (process.env.TG_SHOTS) await page.screenshot({ path: process.env.TG_SHOTS + '/demo-groups.png', scale: 'css' });
  await button('Сохранить').click();
  await expect(accounts.getByRole('article').getByText('Все личные чаты', { exact: true })).toBeVisible();
  await expect(accounts.getByText('Выбрано групп · 1')).toBeVisible();
  await button('Загрузить историю групп').click();
  await expect(accounts.getByRole('checkbox', { name: /Партнёры/ })).toHaveCount(0);
  await accounts.getByRole('checkbox', { name: /Проект/ }).check();
  await button('Загрузить историю · 1').click();
  await expect(accounts.getByText('Готово', { exact: true })).toBeVisible();
  await button('Следующий аккаунт').click();
  await expect(accounts.getByRole('article').getByText('Группы не подключены')).toBeVisible();
  await button('Предыдущий аккаунт').click();
  await button('Выбрать группы').click();
  await expect(accounts.getByRole('checkbox', { name: /Проект/ })).toBeChecked();
  await accounts.getByRole('checkbox', { name: /Проект/ }).uncheck();
  await button('Сохранить').click();
  await expect(accounts.getByRole('button', { name: 'Загрузить историю групп' })).toHaveCount(0);
});
