// Поле «дата» (DateField): календарь с клавиатуры, границы «с — по», закрытие по Escape.
import { test, expect } from './fixtures.js';

const key = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const label = k => k.split('-').reverse().join('.');

test('дата выбирается стрелками и Enter, дни позже «по» недоступны', async ({ page }) => {
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Директору' }).click();
  await page.getByRole('button', { name: 'Свои даты', exact: true }).click();
  const from = page.getByRole('button', { name: /^Период с/ }),
    to = page.getByRole('button', { name: /^Период по/ });
  const toValue = (await to.innerText()).trim();

  // в «с» нельзя выбрать день позже «по»
  await from.click();
  const panel = page.getByRole('dialog', { name: 'Период с' });
  await expect(panel).toBeVisible();
  const [d, m, y] = toValue.split('.').map(Number);
  const after = key(new Date(y, m - 1, d + 1));
  const afterDay = panel.getByRole('button', { name: label(after), exact: true });
  if (await afterDay.count()) await expect(afterDay).toBeDisabled();

  // стрелка влево на день от текущего значения и Enter
  const fromValue = (await from.innerText()).trim();
  const [fd, fm, fy] = fromValue.split('.').map(Number);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await expect(panel).toBeHidden();
  // вправо календарь упирается в «по»: если «с» и «по» совпадают (соседний тест записал период «Сегодня»), шаг
  // вправо не делается, и два шага влево уводят на два дня
  const picked = label(key(new Date(fy, fm - 1, fd - (fromValue === toValue ? 2 : 1))));
  await expect(from).toHaveText(picked);
  await expect(from).toBeFocused();

  // Escape закрывает, не меняя даты
  await from.click();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(from).toHaveText(picked);
});
