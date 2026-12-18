import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_LOGIN, startApi } from './api-harness.mjs';

test('облако: подключение Telegram доступно владельцу до появления диалогов', async () => {
  process.env.TODAY_CRM_TELEGRAM_PORTAL = '1';
  const { admin, owner, addMember } = await startApi('telegram-menu');
  assert.equal(owner.chats, false);
  assert.equal(owner.telegram_portal, true);
  assert.equal((await admin.get('/me')).telegram_portal, true);
  assert.equal((await admin.logIn(ADMIN_LOGIN)).telegram_portal, true);
  const { client } = await addMember('Менеджер');
  assert.equal((await client.get('/me')).telegram_portal, undefined);
  delete process.env.TODAY_CRM_TELEGRAM_PORTAL;
  assert.equal((await admin.get('/me')).telegram_portal, undefined);
});
