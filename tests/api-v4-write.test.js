// Запись своих полей через API в формате amo: ключ с правом fields:write, любые свои поля,
// проверки как в интерфейсе, журнал с именем ключа, пакет — всё или ничего.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('API v4: запись своих полей', async () => {
  const { db, base, close } = await openServer('v4-write');
  // по ключу — без куки входа, по ключу из token; иначе — сессией администратора
  const session = cookieClient(base);
  const byKey = cookieClient(base);
  const call = (path, method, body, status, token) =>
    token
      ? byKey(path, method, body, status, { Authorization: `Bearer ${token}` })
      : session(path, method, body, status);
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'admin-password-1' });
    const writer = (await call('/integrations/keys', 'POST', { name: 'Скрипт', scopes: ['fields:write'] }, 201)).token;
    const reader = (await call('/integrations/keys', 'POST', { name: 'Отчёты', scopes: ['crm:read'] }, 201)).token;
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' LIMIT 1").get();
    const deal = (await call('/deals', 'POST', { name: 'Сделка API', stage_id: stage.id }, 201)).id;
    const contact = (await call('/contacts', 'POST', { name: 'Контакт API' }, 201)).id;
    const score = await call(
      '/custom-fields',
      'POST',
      { entity_type: 'deal', name: 'Скоринг', field_type: 'number', api_only: true },
      201,
    );
    const size = await call(
      '/custom-fields',
      'POST',
      { entity_type: 'deal', name: 'Размер', field_type: 'select', options: ['S', 'M'] },
      201,
    );
    const city = await call(
      '/custom-fields',
      'POST',
      { entity_type: 'contact', name: 'Город', field_type: 'text' },
      201,
    );
    const value = (field, id) =>
      db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(field, id)?.value;
    const cf = (field, v) => ({ field_id: field, values: v == null ? [] : [{ value: v }] });

    // право ключа
    await call(`/v4/leads/${deal}`, 'PATCH', { custom_fields_values: [cf(score.id, 5)] }, 403, reader);
    await call(`/v4/leads/${deal}`, 'PATCH', { custom_fields_values: [cf(score.id, 5)] }, 401);
    // одна сделка: поле «Только из API» и список
    const one = await call(
      `/v4/leads/${deal}`,
      'PATCH',
      { custom_fields_values: [cf(score.id, 87), cf(size.id, 'M')] },
      200,
      writer,
    );
    assert.equal(one.id, deal);
    assert.equal(value(score.id, deal), '87');
    assert.equal(value(size.id, deal), 'M');
    assert.ok(
      db
        .prepare("SELECT 1 FROM activity WHERE deal_id=? AND event='Поле «Скоринг» изменено через API («Скрипт»)'")
        .get(deal),
      'в журнале — с именем ключа',
    );
    // проверки
    await call(`/v4/leads/${deal}`, 'PATCH', { custom_fields_values: [cf(score.id, 'много')] }, 400, writer);
    await call(`/v4/leads/${deal}`, 'PATCH', { custom_fields_values: [cf(size.id, 'XL')] }, 400, writer);
    await call(`/v4/leads/${deal}`, 'PATCH', { custom_fields_values: [cf(city.id, 'Москва')] }, 400, writer);
    await call(`/v4/leads/999999`, 'PATCH', { custom_fields_values: [cf(score.id, 1)] }, 404, writer);
    await call(`/v4/leads/${deal}`, 'PATCH', {}, 400, writer);
    // контакт и стирание значения
    await call(`/v4/contacts/${contact}`, 'PATCH', { custom_fields_values: [cf(city.id, 'Казань')] }, 200, writer);
    assert.equal(value(city.id, contact), 'Казань');
    await call(`/v4/contacts/${contact}`, 'PATCH', { custom_fields_values: [cf(city.id, null)] }, 200, writer);
    assert.equal(value(city.id, contact), undefined);
    // пакет: ошибка в одной записи — не меняется ничего
    await call(
      '/v4/leads',
      'PATCH',
      [
        { id: deal, custom_fields_values: [cf(score.id, 1)] },
        { id: 999999, custom_fields_values: [cf(score.id, 2)] },
      ],
      404,
      writer,
    );
    assert.equal(value(score.id, deal), '87');
    const batch = await call(
      '/v4/leads',
      'PATCH',
      [{ id: deal, custom_fields_values: [cf(score.id, 90)] }],
      200,
      writer,
    );
    assert.equal(batch._embedded.leads[0].id, deal);
    assert.equal(value(score.id, deal), '90');
  } finally {
    await close();
  }
});
