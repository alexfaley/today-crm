// Напоминания о задачах: предложение на странице задач, уведомление в срок, состояние в настройках.
// Уведомления браузера подменены записью вызовов: в автотесте окно разрешения не появляется.
import { test, expect, uniqueName } from './fixtures.js';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__notes = [];
    window.Notification = class {
      // разрешение, как у настоящего браузера, переживает переход по страницам
      static permission = sessionStorage.getItem('e2e-permission') || 'default';
      static requestPermission() {
        sessionStorage.setItem('e2e-permission', 'granted');
        window.Notification.permission = 'granted';
        return Promise.resolve('granted');
      }
      constructor(title, options) {
        window.__notes.push({ title, ...options });
      }
      close() {}
    };
  });
});

test('включил на странице задач — уведомление приходит в срок задачи', async ({ page, api }) => {
  const me = await api.get('/api/me');
  const title = uniqueName('Позвонить');
  await api.post('/api/tasks', { title, owner_id: me.id, due_at: new Date(Date.now() - 60000).toISOString() });

  await page.goto('/tasks');
  const offer = page.getByRole('region', { name: 'Напоминания о задачах' });
  await expect(offer).toBeVisible();
  await offer.getByRole('button', { name: 'Включить' }).click();
  await expect(offer).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__notes.map(note => note.title))).toContain(title);

  // повторно та же задача не напоминает
  await page.reload();
  await page.waitForTimeout(500);
  expect(await page.evaluate(name => window.__notes.filter(note => note.title === name).length, title)).toBe(0);

  await page.goto('/settings');
  await expect(page.getByText('Напоминания о задачах')).toBeVisible();
  await expect(page.getByText('Включены')).toBeVisible();
});
