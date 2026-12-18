// «Переезд из ОМА»: весь путь на настоящем сервере и поддельной ОМА. Сервер — scripts/dev-migration-demo.mjs
// на своём порту у каждого браузера (временная база, вход владельца по случайному паролю из его вывода). Нужна сборка
// интерфейса (npm run build), как для остальных e2e.
import { test as base, expect } from '@playwright/test';
import { openSettingsSection } from './fixtures.js';
import { spawn } from 'node:child_process';

const test = base;
test.describe.configure({ mode: 'serial' });

let proc = null;
let origin = '';
let password = '';
const TOKEN = 'fake-token-for-tests';

// eslint-disable-next-line no-empty-pattern -- Playwright требует разбор объекта первым аргументом
test.beforeAll(async ({}, info) => {
  const port = String(5290 + (info.project.name === 'webkit' ? 1 : 0));
  proc = spawn(process.execPath, ['scripts/dev-migration-demo.mjs'], {
    env: { ...process.env, MIGRATION_DEMO_PORT: port, DEMO_SKIP_BUILD: '1', MIGRATION_PAUSE_MS: '200' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('демо не запустилось: ' + out)), 40_000);
    proc.stdout.on('data', chunk => {
      out += chunk;
      const m = /Пароль:\s+(\S+)/.exec(out);
      if (m && /Остановить:/.test(out)) {
        password = m[1];
        clearTimeout(timer);
        resolve();
      }
    });
    proc.once('exit', () => reject(new Error('демо завершилось: ' + out)));
  });
  origin = `http://127.0.0.1:${port}`;
  await fetch(`${origin}/__demo/amo?mode=fast`, { redirect: 'manual' });
});
test.afterAll(() => proc?.kill('SIGTERM'));

const mode = m => fetch(`${origin}/__demo/amo?mode=${m}`, { redirect: 'manual' });
async function open(page) {
  const r = await page.request.post(`${origin}/api/login`, { data: { email: 'owner@example.test', password } });
  expect(r.ok()).toBeTruthy();
  await page.goto(`${origin}/settings`);
  await openSettingsSection(page, 'Переезд из другой CRM');
}
async function connect(page) {
  await page.getByLabel('Адрес аккаунта ОМА').fill('https://agency.amocrm.ru');
  await page.getByLabel('Токен', { exact: true }).fill(TOKEN);
  await page.getByRole('button', { name: 'Подключиться' }).click();
  await expect(page.getByText('Подключено: «Тестовое агентство»')).toBeVisible();
}
const cancel = async page => {
  await page.getByRole('button', { name: 'Отменить переезд' }).click();
  await page.getByRole('button', { name: 'Точно отменить?' }).click();
  await expect(page.getByText('Переезд отменён')).toBeVisible();
  // отмена до переноса: без пустых итогов «Перенесено 0…» и пустой сверки
  await expect(page.getByText('В CRM ничего не перенесено')).toBeVisible();
  await expect(page.getByText('Сверка по воронкам')).toHaveCount(0);
  await expect(page.getByText(/Перенесено 0/)).toHaveCount(0);
};

test('подключение, воронки, сотрудники, план, перенос и отчёт', async ({ page }) => {
  await open(page);
  await connect(page);
  // токен после подключения нигде не остался
  expect(await page.locator('input[type=password]').count()).toBe(0);
  expect(await page.content()).not.toContain(TOKEN);
  // числа сделок приходят по одной, у воронок свои
  await expect(page.getByText('4 сделки')).toBeVisible();
  await expect(page.getByText('2 сделки')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Контакты и компании без сделок/ })).toBeChecked();
  // сотрудник CRM с той же почтой выбран заранее
  await expect(page.getByRole('button', { name: 'Анна Смирнова' })).toContainText('Анна Смирнова (CRM)');

  await page.getByRole('button', { name: 'Построить план' }).click();
  await expect(
    page.getByText('Дублей склеится: 1 контакт, 0 компаний').or(page.getByText('Дублей склеится: 1')),
  ).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole('button', { name: 'Показать список' }).click();
  await expect(page.getByText('Иван Петров, Иван Петров')).toBeVisible();
  await page.getByRole('button', { name: 'Перенести' }).click();

  await expect(page.getByText('Переезд закончен')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Перенесено 6 контактов, найдено и склеено 1 дубль')).toBeVisible();
  await expect(page.getByText('Сверка по воронкам')).toBeVisible();
  const seen = page.getByRole('button', { name: 'Понятно' });
  await seen.click();
  await expect(seen).toHaveCount(0);
  // отчёт остаётся после «Понятно»
  await page.reload();
  await openSettingsSection(page, 'Переезд из другой CRM');
  await expect(page.getByText('Сверка по воронкам')).toBeVisible();
});

test('ОМА не приняла токен: поле нового токена и «Продолжить»', async ({ page }) => {
  await mode('auth');
  await open(page);
  await connect(page);
  await page.getByRole('button', { name: 'Построить план' }).click();
  const field = page.locator('input[type=password]');
  await expect(field).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('ОМА не принимает токен')).toBeVisible();
  await expect(field).toHaveAttribute('autocomplete', 'off');
  await field.fill(TOKEN);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await expect(page.getByRole('button', { name: 'Перенести' })).toBeVisible({ timeout: 30_000 });
  expect(await page.locator('input[type=password]').count()).toBe(0);
  await cancel(page);
});

test('выгрузка остановилась на ошибке ОМА: «Повторить» продолжает', async ({ page }) => {
  await mode('export');
  await open(page);
  await connect(page);
  await page.getByRole('button', { name: 'Построить план' }).click();
  await expect(page.getByText('Выгрузка остановилась')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Всё, что уже скачано, сохранено')).toBeVisible();
  await mode('ok');
  await page.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByRole('button', { name: 'Перенести' })).toBeVisible({ timeout: 30_000 });
  await cancel(page);
});
