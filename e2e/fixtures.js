// Общие заготовки автотестов: вход тестовым администратором и свои данные через API.
// Каждый тест создаёт сделки и задачи с уникальным именем и не зависит от остальных.
import { test as base, expect } from '@playwright/test';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E_USER } from '../scripts/e2e-user.mjs';

let counter = 0;
// номер процесса в имени: параллельные процессы Playwright в одну миллисекунду иначе давали одно имя
export const uniqueName = prefix =>
  `${prefix} ${Date.now().toString(36)}${process.pid.toString(36)}${(counter++).toString(36)}`;
// свой мобильный номер на каждый вызов: одинаковый телефон у двух контактов — дубль, защита ответит 409.
// Цифры: процесс, миллисекунды, счётчик — номер не повторится ни в соседнем тесте, ни при повторе упавшего.
// { input: '+7 9xx xxx-xx-xx' для формы и API, tel: '+79xxxxxxxxx' для ссылки, shown: '+7 (9xx) xxx-xx-xx' на экране }
export const uniquePhone = () => {
  const digits =
    '9' +
    String(process.pid % 100).padStart(2, '0') +
    String(Date.now() % 1e5).padStart(5, '0') +
    String(counter++ % 100).padStart(2, '0');
  const [a, b, c, d] = [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6, 8), digits.slice(8)];
  return { input: `+7 ${a} ${b}-${c}-${d}`, tel: `+7${digits}`, shown: `+7 (${a}) ${b}-${c}-${d}`, digits };
};

class Api {
  constructor(request) {
    this.request = request;
  }
  // 429 — переждать, сколько сказал сервер: сотрудник у всех тестов сервера один, а звонков и сообщений ему можно
  // 30 в минуту (server/comms/actions.js), и подряд идущие тесты переписки упирались в предел
  async call(method, url, data) {
    let response = await this.request.fetch(url, { method, data });
    while (response.status() === 429) {
      await new Promise(wake => setTimeout(wake, Number(response.headers()['retry-after'] || 1) * 1000));
      response = await this.request.fetch(url, { method, data });
    }
    expect(response.ok(), `${method} ${url}: ${response.status()} ${await response.text()}`).toBeTruthy();
    return response.json();
  }
  get(url) {
    return this.call('GET', url);
  }
  post(url, data) {
    return this.call('POST', url, data);
  }
  patch(url, data) {
    return this.call('PATCH', url, data);
  }
  put(url, data) {
    return this.call('PUT', url, data);
  }
  async pipelines() {
    return this.get('/api/pipelines');
  }
  // этапы воронки по порядку: открытые, затем «Успешно» и «Закрыто»
  async stages(pipelineIndex = 0) {
    const pipelines = await this.pipelines();
    return this.get(`/api/stages?pipeline_id=${pipelines[pipelineIndex].id}`);
  }
  async createDeal(name, stageId, extra = {}) {
    return this.post('/api/deals', { name, stage_id: stageId, price: 1000, ...extra });
  }
  async deal(id) {
    return this.get(`/api/deals/${id}`);
  }
}

export const test = base.extend({
  api: async ({ request }, use) => {
    expect(
      (await request.post('/api/login', { data: E2E_USER })).ok(),
      'вход тестового администратора для API',
    ).toBeTruthy();
    await use(new Api(request));
  },
  page: async ({ page }, use) => {
    const response = await page.request.post('/api/login', { data: E2E_USER });
    expect(response.ok(), 'вход тестового администратора').toBeTruthy();
    await use(page);
  },
});
export { expect };

// замок на сервер: тесты с одним замком идут по одному, даже из разных файлов и процессов. Замок — папка в tmpdir,
// своя на порт сервера; брошенный упавшим процессом замок старше двух минут снимается.
const serverLock = name => [
  async ({ baseURL }, use) => {
    const dir = join(tmpdir(), `today-crm-e2e-${name}-${new URL(baseURL).port}.lock`);
    for (;;) {
      try {
        mkdirSync(dir);
        break;
      } catch {
        try {
          if (Date.now() - statSync(dir).mtimeMs > 120_000) rmSync(dir, { recursive: true, force: true });
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    try {
      await use();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { auto: true, timeout: 300_000 },
];

// Тесты, которые переписывают общий порядок воронок и групп (PUT /api/pipeline-order пишет его целиком), идут по одному
// на сервер: два таких теста в разных процессах стирали друг у друга состав групп
export const exclusiveOrderTest = test.extend({ orderLock: serverLock('order') });

// Тесты звонков и переписки (e2e/comms.spec.js, e2e/chat-window.spec.js) заводят подключения мостика и после себя
// выключают все: сервер отправляет сообщение через единственное включённое подключение канала. Идут по одному
// на сервер
export const commsTest = test.extend({ commsLock: serverLock('comms') });

// раздел настроек в меню по папкам: папка раскрывается, если раздел в свёрнутой; подпись может нести
// красную цифру («Обновления · 1»)
const SETTINGS_FOLDER_OF = {
  'Общие настройки': 'Аккаунт',
  'Ключи API и MCP': 'Аккаунт',
  Пользователи: 'Команда',
  Роли: 'Команда',
  'Воронки и этапы': 'Сделки',
  Поля: 'Сделки',
  'Причины отказа': 'Сделки',
  Telegram: 'Данные',
  Интеграции: 'Данные',
  'Переезд из другой CRM': 'Данные',
  Корзина: 'Данные',
  Уведомления: 'Система',
  Обслуживание: 'Система',
  Обновления: 'Система',
};
export const settingsItem = (page, name) =>
  page
    .locator('.settings-nav')
    .getByRole('button', { name: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( · \\d+)?$') });
// письмо в ленте сделки — одна строка; карточка с «Ответить», цитатой и файлами раскрывается щелчком по теме.
// Щелчок — в начало темы: в длинной строке её середина уходит за многоточие, и WebKit попадает в саму строку
export async function openMail(entry) {
  const peek = entry.locator('.comms-mail-peek');
  if ((await peek.getAttribute('aria-expanded')) !== 'true') await peek.click({ position: { x: 4, y: 4 } });
  await expect(peek).toHaveAttribute('aria-expanded', 'true');
  return entry;
}

export async function openSettingsSection(page, name) {
  const nav = page.locator('.settings-nav');
  await nav.waitFor();
  const item = settingsItem(page, name);
  const folder = SETTINGS_FOLDER_OF[name];
  if (folder && !(await item.isVisible())) {
    const row = nav.locator('.settings-folder', { hasText: folder });
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click();
  }
  await item.click();
}

// Перетаскивание по правилам реального пользователя. dragTo прокручивает список к цели уже после нажатия кнопки:
// строки уезжают из-под курсора, и браузер начинает перенос соседней воронки или не начинает никакого (в списке
// больше экрана это бывало почти всегда: сервер получал ход П2 вместо П1
// избранное воронок). Поэтому обе строки сначала подводим в видимую область, потом берём исходную, когда курсор над ней.
export async function drag(page, source, target, targetPosition) {
  await target.scrollIntoViewIfNeeded();
  await source.scrollIntoViewIfNeeded();
  await expect(async () => {
    await source.hover();
    await expect(source.and(page.locator(':hover'))).toHaveCount(1, { timeout: 500 });
  }).toPass();
  await page.mouse.down();
  await target.hover({ position: targetPosition });
  await page.mouse.up();
}
