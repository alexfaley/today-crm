import { commsTest as test, expect, uniquePhone } from './fixtures.js';
import { bridge, cleanBridges } from './comms-bridge.js';

test.afterEach(async ({ api }) => cleanBridges(api));

test('Автоответы: настройка аккаунта, метка в заявке, сделке и чате, отключение и удаление', async ({
  api,
  page,
  request,
}) => {
  const service = await bridge(api, request, { chat: 'http://127.0.0.1:9/webhook' });
  const button = name => page.getByRole('button', { name, exact: true });
  const open = async () => {
    await page.goto('/settings');
    await button('Данные').click();
    await button('Автоответы').click();
    await expect(button('Добавить правило')).toBeVisible();
  };
  await open();
  await button('Добавить правило').click();
  await page.getByRole('combobox', { name: 'Аккаунт' }).selectOption(String(service.chatLink.id));
  await page.getByRole('combobox', { name: 'Когда отвечать' }).selectOption('keywords');
  await page.getByRole('textbox', { name: /Ключевые слова/ }).fill('счёт\nсколько стоит');
  await page.getByRole('textbox', { name: /Текст сообщения/ }).fill('Уточню стоимость');
  await button('Сохранить').click();
  const rule = page.locator('.template-choice').filter({ hasText: service.chatLink.name });
  await expect(rule).toContainText('Уточню стоимость');
  const phone = uniquePhone();
  const { inbox_lead_id: id } = await service.message({ peer: phone.input, text: 'Пришлите СЧЕТ' });
  await page.goto('/inbox');
  await page.locator('.inbox-list-item', { hasText: phone.digits }).first().click();
  const check = async container => {
    const bubble = container.locator('.comms-bubble.is-out');
    await expect(bubble.locator('.comms-who')).toHaveText('Автоответ');
    await expect(bubble.locator('.comms-text')).toHaveText('Уточню стоимость');
    await expect(container).not.toContainText('autoreply');
  };
  await check(page.locator('.inbox-comms'));
  const stage = (await api.stages()).find(s => s.kind === 'active');
  const { deal_id } = await api.post('/api/inbox/' + id + '/accept', { stage_id: stage.id });
  await page.goto('/deals/' + deal_id);
  await check(page.locator('.comms-window'));
  await button('Открыть чат').click();
  await check(page.locator('.chatw-body'));
  await open();
  await rule.click();
  await page.getByLabel('Правило включено').uncheck();
  await button('Сохранить').click();
  await expect(rule).toContainText('Выключено');
  await rule.click();
  await button('Удалить правило').click();
  await button('Удалить').click();
  await expect(rule).toHaveCount(0);
  await expect(button('Добавить правило')).toBeVisible();
});
