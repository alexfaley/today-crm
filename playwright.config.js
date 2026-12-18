// today CRM: автотесты интерфейса. У каждого браузера свой сервер со свежей демо-базой (scripts/e2e-server.mjs),
// поэтому прогоны не мешают друг другу. Локально Chromium — это установленный Google Chrome, в CI — сборка Playwright.
import { defineConfig, devices } from '@playwright/test';

// тесты считают «сегодня» по часам своего процесса, браузер — по Москве (timezoneId ниже). В CI часы по UTC, и с 00:00
// до 03:00 по Москве даты расходились: 12 тестов календаря и задач падали. Процессы тестов
// и e2e-сервера живут по тому же поясу, что браузер
process.env.TZ = 'Europe/Moscow';

// E2E_PORT_BASE (по умолчанию 3200): chromium берёт base+1, webkit base+2. Папки e2e-баз зависят от порта, поэтому
// два одновременных прогона в соседних worktree разводим разной базой (CI не трогаем)
const portBase = Number(process.env.E2E_PORT_BASE || 3200);

// E2E_BROWSER=chromium|webkit — один браузер со своим сервером: в CI каждый браузер идёт своей задачей параллельно
const browsers = [
  {
    name: 'chromium',
    port: portBase + 1,
    use: { ...devices['Desktop Chrome'], channel: process.env.CI ? undefined : 'chrome' },
  },
  { name: 'webkit', port: portBase + 2, use: { ...devices['Desktop Safari'] } },
].filter(browser => !process.env.E2E_BROWSER || browser.name === process.env.E2E_BROWSER);
if (!browsers.length) throw new Error(`E2E_BROWSER=${process.env.E2E_BROWSER}: такого браузера нет (chromium, webkit)`);

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  // карантин: тесты с @flaky в названии не идут в основной прогон, их гоняет `npm run e2e:flaky` (E2E_FLAKY=1)
  grepInvert: process.env.E2E_FLAKY ? undefined : /@flaky/,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  // без явного числа Playwright берёт половину ядер: на машине GitHub (2 ядра) — один поток, e2e шли 28–30 мин
  // при пределе 30. Два потока на браузер; локально — по ядрам Мака
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { locale: 'ru-RU', timezoneId: 'Europe/Moscow', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  // снимки экранов (e2e/visual.spec.js) сравниваются только в CI на Linux: на машине разработчика шрифты рисуются иначе
  ignoreSnapshots: !process.env.CI,
  // недостающий эталон CI записывает, а не падает; записанные выкладываются архивом visual-snapshots
  updateSnapshots: 'missing',
  expect: { timeout: 5_000, toHaveScreenshot: { maxDiffPixelRatio: 0.002 } },
  projects: browsers.map(({ name, port, use }) => ({
    name,
    use: { ...use, viewport: { width: 1600, height: 900 }, baseURL: `http://127.0.0.1:${port}` },
  })),
  webServer: browsers.map(({ port }) => ({
    command: `node scripts/e2e-server.mjs ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    // гости включены: e2e/guest*.spec.js, invites.spec.js (на боевом сервере TODAY_CRM_GUESTS=0, пока гости на боевом сервере выключены).
    // Запись звонка в e2e/comms.spec.js отдаёт свой сервер теста на 127.0.0.1: только этот адрес и только для записи
    env: { TODAY_CRM_GUESTS: '1', TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS: '127.0.0.1' },
    timeout: 60_000,
  })),
});
