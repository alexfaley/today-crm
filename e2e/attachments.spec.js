// Вкладка «Файлы» карточки сделки: пустой список, загрузка нескольких файлов, кнопка недоступна во время загрузки,
// ошибка сервера и пустой файл показаны текстом, после ошибки кнопка снова работает, тот же файл можно выбрать повторно.
import { test, expect, uniqueName } from './fixtures.js';

const file = (name, text = 'содержимое ' + name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });

async function openFiles(page, api) {
  const [stage] = await api.stages();
  const deal = await api.createDeal(uniqueName('Вложения'), stage.id);
  await page.goto(`/deals/${deal.id}`);
  await page.locator('.detail-tabs').getByRole('button', { name: 'Файлы' }).click();
  const box = page.locator('.attachments');
  await expect(box).toBeVisible();
  return {
    deal,
    box,
    input: box.locator('input[type=file]'),
    button: box.getByRole('button', { name: /ПРИКРЕПИТЬ ФАЙЛ|Загрузка…/ }),
  };
}

test('пусто, загрузка двух файлов, повтор того же файла', async ({ page, api }) => {
  const { deal, box, input, button } = await openFiles(page, api);
  await expect(box.getByText('Файлов пока нет')).toBeVisible();
  await expect(box.locator('.attachments-head')).toContainText('Файлы · 0');

  await input.setInputFiles([file('первый.txt'), file('второй.txt', 'x'.repeat(2048))]);
  const items = box.locator('.attachment-item');
  await expect(items).toHaveCount(2);
  await expect(box.locator('.attachments-head')).toContainText('Файлы · 2');
  await expect(box.getByText('Файлов пока нет')).toHaveCount(0);
  await expect(items.filter({ hasText: 'второй.txt' })).toContainText('2 КБ');
  await expect(items.filter({ hasText: 'первый.txt' })).toHaveAttribute('href', /\/api\/attachments\/\d+\/download$/);
  await expect(button).toHaveText(/ПРИКРЕПИТЬ ФАЙЛ/);
  await expect(button).toBeEnabled();

  // тот же файл ещё раз: поле выбора очищено после загрузки, иначе браузер не пришлёт событие выбора
  await expect(input).toHaveValue('');
  await input.setInputFiles([file('первый.txt')]);
  await expect(items).toHaveCount(3);
  const saved = await api.get(`/api/deals/${deal.id}`);
  expect(saved.attachments.map(a => a.filename).sort()).toEqual(['второй.txt', 'первый.txt', 'первый.txt']);
});

test('во время загрузки кнопка недоступна и подписана «Загрузка…»', async ({ page, api }) => {
  const { box, input, button } = await openFiles(page, api);
  let release;
  const held = new Promise(resolve => (release = resolve));
  await page.route('**/api/attachments/deal/*', async route => {
    await held;
    await route.continue();
  });
  await input.setInputFiles([file('медленный.txt')]);
  await expect(button).toHaveText(/Загрузка…/);
  await expect(button).toBeDisabled();
  release();
  await expect(box.locator('.attachment-item')).toHaveCount(1);
  await expect(button).toHaveText(/ПРИКРЕПИТЬ ФАЙЛ/);
  await expect(button).toBeEnabled();
});

test('ошибка сервера и пустой файл показаны, кнопка снова работает', async ({ page, api }) => {
  const { box, input, button } = await openFiles(page, api);
  await page.route('**/api/attachments/deal/*', route =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Диск сервера полон' }),
    }),
  );
  await input.setInputFiles([file('сломается.txt')]);
  await expect(page.getByText('Диск сервера полон')).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(box.locator('.attachment-item')).toHaveCount(0);
  await page.unroute('**/api/attachments/deal/*');

  await input.setInputFiles([file('пустой.txt', '')]);
  await expect(page.getByText('Файл должен быть непустым и не больше 15 МБ')).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(box.locator('.attachment-item')).toHaveCount(0);

  // после ошибок загрузка работает
  await input.setInputFiles([file('после ошибки.txt')]);
  await expect(box.locator('.attachment-item')).toHaveCount(1);
});
