import { commsTest as test, expect, uniqueName } from './fixtures.js';
import { bridge, cleanBridges, dealWithContact } from './comms-bridge.js';

test.afterEach(async ({ api }) => cleanBridges(api));

test('Диалоги: отказ клиента, проверка черновика, отправка и остановка рассылки', async ({ api, page, request }) => {
  const service = await bridge(api, request, { chat: 'http://127.0.0.1:9/' });
  const { contact, deal, phone } = await dealWithContact(api, 'Рассылка');
  await service.message({ deal_id: deal.id, contact_id: contact.id, peer: phone.input, text: 'Добрый день!' });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto('/chats');
  const chat = page.locator('.dialogs-row').filter({ hasText: contact.name });
  await chat.click();
  const off = page.getByLabel('Не писать рассылки');
  await off.click();
  await expect(off).toBeChecked();
  await button('Рассылки').click();
  await button('Новая рассылка').click();
  const title = uniqueName('Акция');
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page.getByLabel('Аккаунт мессенджера').selectOption({ value: service.chatLink.id + ':whatsapp' });
  await page.getByLabel('Текст сообщения', { exact: true }).fill('Добрый день, {имя}!');
  const hour = delta => String((new Date().getHours() + delta + 24) % 24).padStart(2, '0') + ':00';
  await page.getByLabel('С', { exact: true }).fill(hour(-1));
  await page.getByLabel('До', { exact: true }).fill(hour(2));
  await button('Сохранить и проверить получателей').click();
  await expect(button('Запустить рассылку')).toBeDisabled();
  await button('Оставить в черновиках').click();
  await button('← Диалоги').click();
  await off.click();
  await expect(off).not.toBeChecked();
  await button('Рассылки').click();
  const card = page.locator('.mailing-panel').filter({ hasText: title });
  await card.getByText('Проверить получателей').click();
  await expect(page.locator('.mailing-people')).toContainText(contact.name);
  await button('Запустить рассылку').click();
  await card.getByText('Получатели', { exact: true }).click();
  await expect(card.locator('.mailing-people')).toContainText(contact.name);
  await expect
    .poll(async () => (await api.get('/api/deals/' + deal.id + '/communications')).some(m => m.subject === 'mailing'))
    .toBeTruthy();
  await card.getByText('Приостановить', { exact: true }).click();
  await expect(card).toContainText('Приостановлена');
  await card.getByText('Остановить', { exact: true }).click();
  await expect(card).toContainText('Остановлена');
  await button('← Диалоги').click();
  await expect(page.locator('.comms-bubble').filter({ hasText: 'Добрый день, ' + contact.name })).toContainText(
    'Рассылка',
  );
});
