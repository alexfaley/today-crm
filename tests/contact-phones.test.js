// today CRM: маски телефона и почты контакта, «+ Создать компанию» из поля сделки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('телефоны контакта по маске, почта проверяется, компания создаётся из поля сделки', async () => {
  const { base, close } = await openServer('contact-phones');
  const request = cookieClient(base);
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    const contact = async id => request(`/contacts/${id}`);

    // создание: номера по маске, почта строчными без пробелов
    const { id } = await request(
      '/contacts',
      'POST',
      { name: 'Иван', phone: '8 916 123 45 67', work_phone: '84951234567 доб 12', email: ' Ivan@Mail.RU ' },
      201,
    );
    let row = await contact(id);
    assert.equal(row.phone, '+7 (916) 123-45-67');
    assert.equal(row.work_phone, '+7 (495) 123-45-67 доб. 12');
    assert.equal(row.email, 'ivan@mail.ru');

    // неверная почта — ошибка, ничего не меняется
    const bad = await request(`/contacts/${id}`, 'PATCH', { email: 'ivan@mail' }, 400);
    assert.equal(bad.error, 'Проверьте почту');
    await request('/contacts', 'POST', { name: 'Пётр', email: 'petr' }, 400);
    assert.equal((await contact(id)).email, 'ivan@mail.ru');

    // чужая страна — как ввели; правка имени не трогает телефоны
    await request(`/contacts/${id}`, 'PATCH', { phone: '+380 44 123 45 67' });
    await request(`/contacts/${id}`, 'PATCH', { name: 'Иван Петров' });
    row = await contact(id);
    assert.equal(row.phone, '+380 44 123 45 67');
    assert.equal(row.work_phone, '+7 (495) 123-45-67 доб. 12');
    assert.ok(row.activity.some(item => item.event.includes('Поле «Мобильный телефон»')));

    // поиск находит по рабочему номеру в другом написании
    const found = await request('/search?q=' + encodeURIComponent('8 495 123 45 67'));
    assert.ok(found.contacts.some(item => item.id === id));

    // быстрая сделка: один «Телефон» — городской уходит в «Рабочий»; неверная почта — ошибка
    const pipeline = (await request('/pipelines'))[0];
    const [stage] = (await request(`/stages?pipeline_id=${pipeline.id}`)).filter(s => s.kind === 'active');
    await request(
      '/deals/quick',
      'POST',
      { name: 'С почтой', stage_id: stage.id, contact_name: 'Ольга', contact_email: 'olga@' },
      400,
    );
    const quick = await request(
      '/deals/quick',
      'POST',
      { name: 'Сделка', stage_id: stage.id, contact_name: 'Ольга', contact_phone: '8 (495) 765-43-21' },
      201,
    );
    const deal = await request(`/deals/${quick.id}`);
    row = await contact(deal.contact_id);
    assert.equal(row.phone, '');
    assert.equal(row.work_phone, '+7 (495) 765-43-21');

    // новый контакт из сделки: два телефона, неверная почта — ошибка
    await request(`/deals/${quick.id}/contacts/new`, 'POST', { name: 'Анна', email: 'anna@@x.ru' }, 400);
    const anna = await request(
      `/deals/${quick.id}/contacts/new`,
      'POST',
      { name: 'Анна', phone: '9161112233', work_phone: '+7 (495) 111-22-33 доб. 7', email: 'Anna@X.ru' },
      201,
    );
    row = await contact(anna.id);
    assert.deepEqual(
      [row.phone, row.work_phone, row.email],
      ['+7 (916) 111-22-33', '+7 (495) 111-22-33 доб. 7', 'anna@x.ru'],
    );

    const key = await request('/integrations/keys', 'POST', { name: 'MCP', scopes: ['crm:read'] }, 201);
    const v4 = await request(`/v4/contacts/${anna.id}`, 'GET', null, 200, { Authorization: `Bearer ${key.token}` });
    const phones = v4.custom_fields_values.find(f => f.field_code === 'PHONE').values;
    assert.deepEqual(phones, [
      { value: '+7 (916) 111-22-33', enum_code: 'MOB' },
      { value: '+7 (495) 111-22-33 доб. 7', enum_code: 'WORK' },
    ]);

    // «+ Создать компанию» из поля сделки: новая — создаётся, то же название в другом регистре — та, что есть
    const created = await request('/companies', 'POST', { name: 'Ромашка', reuse: true }, 201);
    assert.equal(created.name, 'Ромашка');
    const again = await request('/companies', 'POST', { name: 'РОМАШКА', reuse: true });
    assert.deepEqual(again, { id: created.id, name: 'Ромашка', existing: true });
    await request(`/deals/${quick.id}`, 'PATCH', { company_id: again.id });
    assert.equal((await request(`/deals/${quick.id}`)).company_name, 'Ромашка');
  } finally {
    await close();
  }
});
