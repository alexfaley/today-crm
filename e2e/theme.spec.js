// Тема: кнопка внизу бокового меню (меню «Тема и скин») и «Настройки → Общие»
// переключают одну и ту же тему; выбор помнится в браузере и ставится до первой отрисовки (public/theme-boot.js);
// «Авто» — по умолчанию, как в системе, и следит за её сменой.
import { test, expect, openSettingsSection } from './fixtures.js';
import { E2E_THEME_USER } from '../scripts/e2e-user.mjs';

// темы и скины — у своего администратора: скин общего нагружал соседние тесты.
// Тема и скин хранятся у сотрудника на сервере, поэтому тесты файла идут по очереди в одном потоке: иначе повтор
// упавшего теста шёл параллельно с соседними и видел их скин. Перед каждым тестом выбор сброшен: «Авто», без скина
// (тест «Авто» падал в общем прогоне при выпуске)
test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ page }) => {
  const response = await page.request.post('/api/login', { data: E2E_THEME_USER });
  expect(response.ok(), 'вход администратора тестов тем').toBeTruthy();
  expect((await page.request.put('/api/me/theme', { data: { theme: 'auto' } })).ok(), 'сброс темы').toBeTruthy();
  expect((await page.request.put('/api/me/skin', { data: { skin: '' } })).ok(), 'сброс скина').toBeTruthy();
});

// выбор темы и скина уходит на сервер отдельным запросом; перезагрузка до ответа читает с сервера прежний выбор,
// и страница возвращает его поверх нового (под нагрузкой при выпуске). Ждём сохранения до перезагрузки
const saved = (page, what) =>
  page.waitForResponse(r => r.url().endsWith(`/api/me/${what}`) && r.request().method() === 'PUT' && r.ok());

const pageBg = page => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

// выбор темы в меню кнопки внизу боковой панели
const pickTheme = async (page, name) => {
  await page.locator('.side .theme-toggle').click();
  const done = saved(page, 'theme');
  await page.getByRole('menu', { name: 'Тема и скин' }).getByRole('menuitemradio', { name }).click();
  await done;
};

test('тема: меню кнопки внизу, выбор переживает перезагрузку, «Авто» следит за системой', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/deals');
  const html = page.locator('html');
  const side = page.locator('.side');
  const light = await pageBg(page);
  // по умолчанию «Авто», система светлая
  await expect(side.getByRole('button', { name: 'Авто' })).toBeVisible();
  await expect(html).not.toHaveAttribute('data-theme', 'graphite');
  await pickTheme(page, 'Тёмная');
  await expect(html).toHaveAttribute('data-theme', 'graphite');
  expect(await pageBg(page)).not.toBe(light);
  await pickTheme(page, 'Светлая');
  await expect(html).not.toHaveAttribute('data-theme', 'graphite');
  await expect(side.getByRole('button', { name: 'Светлая' })).toBeVisible();
  // светлая держится и при тёмной системе
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(html).not.toHaveAttribute('data-theme', 'graphite');

  await page.goto('/settings');
  await openSettingsSection(page, 'Общие настройки');
  const group = page.getByRole('group', { name: 'Тема оформления' });
  await expect(group.getByRole('button', { name: 'Светлая' })).toHaveAttribute('aria-pressed', 'true');
  const autoSaved = saved(page, 'theme');
  await group.getByRole('button', { name: 'Авто' }).click();
  await autoSaved;
  await expect(html).toHaveAttribute('data-theme', 'graphite');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).not.toHaveAttribute('data-theme', 'graphite');
  expect(await pageBg(page)).toBe(light);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'graphite');
  await expect(side.getByRole('button', { name: 'Авто' })).toBeVisible();
});

// Скины: выбор в том же меню, скин заменяет тему и ставит свой логотип;
// выбор темы выключает скин; ?skin=off — аварийный выход; страница входа и телефон — без скина.
test('скин: включается из меню, свой логотип и цвета, выбор темы выключает, ?skin=off', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/deals');
  const html = page.locator('html');
  // наведение мышью открывает меню, уход курсора закрывает
  await page.locator('.side .theme-toggle').hover();
  await expect(page.getByRole('menu', { name: 'Тема и скин' })).toBeVisible();
  await page.mouse.move(700, 300);
  await expect(page.getByRole('menu', { name: 'Тема и скин' })).toBeHidden();
  await page.locator('.side .theme-toggle').click();
  const skinSaved = saved(page, 'skin');
  await page.getByRole('menuitemradio', { name: /GTA-6/ }).click();
  await skinSaved;
  await expect(html).toHaveAttribute('data-skin', 'gta6');
  await expect(html).toHaveAttribute('data-theme', 'graphite');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()),
  ).toBe('#e0237a');
  await expect(page.locator('.side img').first()).toHaveAttribute('src', /skins\/gta6\/logo\.png$/);
  await expect(page.locator('.side .theme-toggle')).toContainText('GTA-6');
  // выбор хранится у сотрудника: после перезагрузки скин на месте
  await page.reload();
  await expect(html).toHaveAttribute('data-skin', 'gta6');
  // аварийный выход
  await page.goto('/deals?skin=off');
  await expect(html).not.toHaveAttribute('data-skin', /./);
  await page.goto('/deals');
  await pickTheme(page, 'Светлая');
  await expect(html).not.toHaveAttribute('data-skin', /./);
  await expect(page.locator('.side img').first()).not.toHaveAttribute('src', /skins/);
});

// пасхалка Win_XP: на 16-е наведение на логотип — подсказка с «ключом продукта»
test('скин Win_XP: на 16-е наведение на логотип всплывает ключ продукта', async ({ page }) => {
  await page.goto('/deals');
  await page.locator('.side .theme-toggle').click();
  await page.getByRole('menuitemradio', { name: /Win_XP/ }).click();
  const logo = page.locator('.side .today-brand');
  const tip = page.getByRole('tooltip');
  for (let i = 1; i <= 16; i++) {
    await logo.hover();
    if (i < 16) await expect(tip).toHaveCount(0);
    await page.mouse.move(700, 400);
  }
  await logo.hover();
  await expect(tip).toHaveCount(0);
  for (let i = 1; i < 16; i++) {
    await page.mouse.move(700, 400);
    await logo.hover();
  }
  await expect(tip).toContainText('TODAY-CRM29-SK1NS-W1NXP-2OO1A');
  await page.mouse.move(700, 400);
  await expect(tip).toHaveCount(0);
  await page.locator('.side .theme-toggle').click();
  await page.getByRole('menuitemradio', { name: 'Без скина' }).click();
});

// «при открытом фильтре клик по теме в меню не закрывает окно фильтров»
test('меню «Тема и скин» закрывает открытый фильтр сделок', async ({ page }) => {
  await page.goto('/deals');
  const filter = page.getByRole('region', { name: 'Фильтр сделок' });
  await page.getByRole('button', { name: 'Открыть фильтр' }).click();
  await expect(filter).toBeVisible();
  await page.locator('.side .theme-toggle').click();
  await expect(page.getByRole('menu', { name: 'Тема и скин' })).toBeVisible();
  await expect(filter).toBeHidden();
});

// свой скин: архив ZIP в «Настройки → Общие → Оформление», скин включается сам, ошибки проверки
// видны сразу, удаление возвращает обычный вид
test('свой скин: загрузка архива, ошибки проверки, удаление', async ({ page }) => {
  const { createRequire } = await import('node:module');
  const zlib = await import('node:zlib');
  const require = createRequire(import.meta.url);
  const { PNG } = require('../vendor/pngjs-7.0.0/lib/png.js');
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(180);
  const logo = PNG.sync.write(png);
  // ZIP в папке, как его собирает Finder: skin.json сжат, картинка лежит как есть
  const zip = files => {
    const locals = [],
      central = [];
    let offset = 0;
    for (const [name, data, deflate] of files) {
      const body = deflate ? zlib.deflateRawSync(data) : data;
      const nameBuf = Buffer.from(name);
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0);
      head.writeUInt16LE(deflate ? 8 : 0, 8);
      head.writeUInt32LE(zlib.crc32(data) >>> 0, 14);
      head.writeUInt32LE(body.length, 18);
      head.writeUInt32LE(data.length, 22);
      head.writeUInt16LE(nameBuf.length, 26);
      const dir = Buffer.alloc(46);
      dir.writeUInt32LE(0x02014b50, 0);
      dir.writeUInt16LE(deflate ? 8 : 0, 10);
      dir.writeUInt32LE(zlib.crc32(data) >>> 0, 16);
      dir.writeUInt32LE(body.length, 20);
      dir.writeUInt32LE(data.length, 24);
      dir.writeUInt16LE(nameBuf.length, 28);
      dir.writeUInt32LE(offset, 42);
      locals.push(head, nameBuf, body);
      central.push(dir, nameBuf);
      offset += 30 + nameBuf.length + body.length;
    }
    const size = central.reduce((sum, b) => sum + b.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(size, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, ...central, end]);
  };
  const skin = {
    format: 1,
    name: 'Морской e2e',
    logo: 'logo.png',
    tokens: { '--accent': '#1f6fb2', '--text': '#10202f', '--surface': '#ffffff' },
  };
  const archive = zip([
    ['sea/', Buffer.alloc(0), false],
    ['sea/skin.json', Buffer.from(JSON.stringify(skin)), true],
    ['sea/logo.png', logo, false],
    ['__MACOSX/sea/._logo.png', Buffer.from('junk'), false],
  ]);

  await page.goto('/settings');
  await openSettingsSection(page, 'Общие настройки');
  const html = page.locator('html');
  const files = page.locator('input[type=file][aria-label="Файлы скина"]');
  // ошибка проверки: текст не читается на фоне — скин не загружается, причина на экране
  await files.setInputFiles({
    name: 'skin.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ ...skin, logo: undefined, tokens: { '--text': '#ffffff', '--surface': '#fefefe' } }),
    ),
  });
  await expect(page.getByRole('alert')).toContainText('Не читается');
  await expect(html).not.toHaveAttribute('data-skin', 'custom');

  await files.setInputFiles({ name: 'sea.zip', mimeType: 'application/zip', buffer: archive });
  await expect(html).toHaveAttribute('data-skin', 'custom');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()),
  ).toBe('#1f6fb2');
  await expect(page.locator('.side img').first()).toHaveAttribute('src', /\/api\/me\/custom-skin\/files\/logo\.png/);
  await expect(page.locator('.side img').first()).toHaveJSProperty('complete', true);
  expect(
    await page
      .locator('.side img')
      .first()
      .evaluate(img => img.naturalWidth),
  ).toBe(8);
  await expect(page.locator('.custom-skin-name')).toContainText('Морской e2e');

  // после перезагрузки свой скин на месте и есть в меню скинов
  await page.reload();
  await expect(html).toHaveAttribute('data-skin', 'custom');
  await page.locator('.side .theme-toggle').click();
  await expect(page.getByRole('menuitemradio', { name: /Морской e2e/ })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  await openSettingsSection(page, 'Общие настройки');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(html).not.toHaveAttribute('data-skin', /./);
  await expect(page.getByRole('button', { name: 'Загрузить скин' })).toBeVisible();
});

// «Загрузить свой скин»: первая строка скинов в меню темы — ссылка-якорь на блок в настройках
test('меню скинов: ссылка «Загрузить свой скин» ведёт к блоку в настройках', async ({ page }) => {
  await page.goto('/deals');
  await page.locator('.side .theme-toggle').click();
  const menu = page.getByRole('menu', { name: 'Тема и скин' });
  const items = menu.locator('a[role=menuitem], button[role=menuitemradio]');
  const labels = await items.allInnerTexts();
  const link = labels.findIndex(text => text.includes('Загрузить свой скин'));
  expect(link).toBe(labels.findIndex(text => text.includes('Без скина')) - 1);
  await expect(menu.getByRole('menuitem', { name: 'Загрузить свой скин' })).toHaveAttribute(
    'href',
    /\/settings#custom-skin$/,
  );
  await menu.getByRole('menuitem', { name: 'Загрузить свой скин' }).click();
  await expect(page).toHaveURL(/\/settings#custom-skin$/);
  await expect(page.locator('#custom-skin')).toBeInViewport();
  await expect(menu).toBeHidden();
  // по адресу с якорем: сразу «Общие настройки» и блок на экране
  await page.goto('/deals');
  await page.goto('/settings#custom-skin');
  await expect(page.locator('#custom-skin')).toBeInViewport();
});
