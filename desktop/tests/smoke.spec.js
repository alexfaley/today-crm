// Настольная обёртка today CRM.
/* global process, fetch */
import { _electron as electron, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { URL } from 'node:url';
import electronBinary from 'electron';

const packaged = process.env.TODAY_CRM_DESKTOP_TEST_BINARY;
// Демо-база лежит в рабочей папке сборки, если её готовили с prepare.js --demo (npm run dist:demo).
const runtime = !packaged
  ? join(dirname(import.meta.dirname), 'out', 'runtime')
  : process.platform === 'darwin'
    ? join(dirname(dirname(resolve(packaged))), 'Resources', 'runtime')
    : join(dirname(resolve(packaged)), 'resources', 'runtime');
const demoBuild = existsSync(join(runtime, 'demo', 'today-crm.db'));

async function launch(profile) {
  return electron.launch({
    executablePath: packaged ? resolve(packaged) : electronBinary,
    args: packaged ? [] : [dirname(import.meta.dirname)],
    env: { ...process.env, TODAY_CRM_DESKTOP_USER_DATA: profile },
  });
}

function command(app, label, action = 'click') {
  return app.evaluate(
    ({ Menu }, { label, action }) => {
      const item = Menu.getApplicationMenu()?.items[0]?.submenu.items.find(item => item.label === label);
      if (action === 'enabled') return item?.enabled ?? false;
      if (item?.enabled) item.click();
    },
    { label, action },
  );
}

test('первая настройка, доска сделок, копия и выход', async () => {
  test.skip(demoBuild, 'сборка с демо-данными открывается входом, а не первой настройкой');
  const profile = await mkdtemp(join(tmpdir(), 'today-crm-desktop-'));
  let app;
  try {
    app = await launch(profile);
    const window = await app.firstWindow();
    await expect(window.getByText('Создайте первый аккаунт администратора')).toBeVisible();
    const local = new URL(window.url());
    expect(local.hostname).toBe('127.0.0.1');
    const addresses = [
      ...new Set(
        Object.values(networkInterfaces())
          .flat()
          .filter(info => info && info.family === 'IPv4' && !info.internal)
          .map(info => info.address),
      ),
    ];
    let settings = JSON.parse(await readFile(join(profile, 'desktop.json'), 'utf8'));
    expect(settings.officeAccess).toBe(false);

    await window.getByLabel('Имя').fill('Тестовый администратор');
    await window.getByLabel('Email').fill('desktop@example.test');
    await window.getByLabel('Пароль').fill(randomUUID());
    await window.getByRole('button', { name: 'Создать аккаунт' }).click();
    const firstColumn = window.getByRole('heading', { name: 'НОВЫЙ ЛИД' });
    await expect(firstColumn).toBeVisible();
    expect((await stat(join(profile, 'today-crm.db'))).size).toBeGreaterThan(0);

    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await command(app, 'Сделать копию сейчас');
    const copies = join(profile, 'backups');
    await expect
      .poll(async () => (await readdir(copies).catch(() => [])).filter(name => name.startsWith('today-crm-')))
      .toHaveLength(1);
    const [copy] = (await readdir(copies)).filter(name => name.startsWith('today-crm-'));
    expect((await stat(join(copies, copy, 'manifest.json'))).size).toBeGreaterThan(0);
    await expect.poll(() => command(app, 'Доступ из сети офиса', 'enabled')).toBe(true);

    await command(app, 'Доступ из сети офиса');
    await expect.poll(() => command(app, 'Показать адрес и QR-код', 'enabled')).toBe(true);
    await expect(firstColumn).toBeVisible();
    settings = JSON.parse(await readFile(join(profile, 'desktop.json'), 'utf8'));
    expect(settings).toEqual({ officeAccess: true, port: Number(local.port) });

    const panelOpened = app.waitForEvent('window');
    await command(app, 'Показать адрес и QR-код');
    const panel = await panelOpened;
    if (addresses.length) {
      await expect(panel.getByRole('img', { name: /^QR-код для / })).toHaveCount(addresses.length);
    } else {
      await expect(panel.getByText(/Подключите этот компьютер к сети офиса/)).toBeVisible();
    }

    await app.close();
    app = undefined;
    await expect(fetch(new URL('/api/status', local))).rejects.toThrow();
    app = await launch(profile);
    await expect.poll(() => command(app, 'Показать адрес и QR-код', 'enabled')).toBe(true);
    await expect((await app.firstWindow()).getByRole('heading', { name: 'НОВЫЙ ЛИД' })).toBeVisible();
    await command(app, 'Доступ из сети офиса');
    await expect.poll(() => command(app, 'Доступ из сети офиса', 'enabled')).toBe(true);
    expect(JSON.parse(await readFile(join(profile, 'desktop.json'), 'utf8')).officeAccess).toBe(false);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('ошибка базы видна в окне приложения', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'today-crm-desktop-error-'));
  let app;
  try {
    await mkdir(join(profile, 'today-crm.db'));
    app = await launch(profile);
    const window = await app.firstWindow();
    await expect(window.getByRole('heading', { name: 'Сервер CRM недоступен' })).toBeVisible();
    await expect(window.getByText(/Проверьте доступ к файлу базы today-crm.db/)).toBeVisible();
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('сборка с демо-данными: пустой профиль получает демо-базу, своя база не заменяется', async () => {
  test.skip(!demoBuild, 'сборка без демо-данных');
  const profile = await mkdtemp(join(tmpdir(), 'today-crm-desktop-demo-'));
  let app;
  try {
    app = await launch(profile);
    let window = await app.firstWindow();
    await expect(window.getByRole('button', { name: 'Войти' })).toBeVisible();
    await expect(window.getByText('Создайте первый аккаунт администратора')).toHaveCount(0);
    expect(await readdir(join(profile, 'uploads'))).toHaveLength(
      (await readdir(join(runtime, 'demo', 'uploads'))).length,
    );

    await window.getByLabel('Email').fill('admin@demo.example');
    await window.getByLabel('Пароль').fill('demo-only-local-password');
    await window.getByRole('button', { name: 'Войти' }).click();
    await expect(window.getByRole('heading', { name: 'НОВЫЙ ЛИД' })).toBeVisible();
    await expect(window.locator('.deal-card').first()).toBeVisible();

    // Повторный запуск не копирует демо-базу заново: иначе сессия входа пропала бы вместе с прежней базой.
    await app.close();
    app = await launch(profile);
    window = await app.firstWindow();
    await expect(window.locator('.deal-card').first()).toBeVisible();
    await expect(window.getByRole('button', { name: 'Войти' })).toHaveCount(0);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
