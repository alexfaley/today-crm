// today CRM: контакт — хотя бы одно поле, без имени называется первым заполненным; сделка без
// названия получает свой номер; заявки с формы сайта и через API принимаются как пришли.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('обязательные поля: контакт хоть одним полем, сделка номером, заявки без проверок', async () => {
  const { base, close } = await openServer('required-rules');
  const request = cookieClient(base);
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    // контакт: пусто всё — ошибка; только телефон — имя по телефону
    const empty = await request('/contacts', 'POST', { name: '' }, 400);
    assert.equal(empty.error, 'Заполните хотя бы одно поле контакта');
    const byPhone = await request('/contacts', 'POST', { phone: '89161234567' }, 201);
    assert.equal((await request(`/contacts/${byPhone.id}`)).name, '+7 (916) 123-45-67');

    // сделка без названия — «#номер», как в ссылке; «Новая сделка» знает номер заранее
    const pipeline = (await request('/pipelines'))[0];
    const [stage] = (await request(`/stages?pipeline_id=${pipeline.id}`)).filter(s => s.kind === 'active');
    const { number } = await request('/deals/next-number');
    const quick = await request('/deals/quick', 'POST', { name: '', stage_id: stage.id }, 201);
    assert.equal(quick.id, number);
    assert.equal((await request(`/deals/${quick.id}`)).name, `#${quick.id}`);
    // правка с пустым названием — снова номер
    await request(`/deals/${quick.id}`, 'PATCH', { name: 'Своё' });
    await request(`/deals/${quick.id}`, 'PATCH', { name: '' });
    assert.equal((await request(`/deals/${quick.id}`)).name, `#${quick.id}`);

    // новый контакт в сделке: без имени, только почта
    const contact = await request(`/deals/${quick.id}/contacts/new`, 'POST', { email: 'Only@Mail.ru' }, 201);
    assert.equal((await request(`/contacts/${contact.id}`)).name, 'only@mail.ru');
    await request(`/deals/${quick.id}/contacts/new`, 'POST', { company_id: null }, 400);

    // заявка через API — любая, даже пустая
    const key = await request('/integrations/keys', 'POST', { name: 'Сайт', scopes: ['leads:write'] }, 201);
    await request('/v1/leads', 'POST', { pipeline_id: pipeline.id }, 201, { Authorization: `Bearer ${key.token}` });
    // форма сайта — тоже
    const form = await request(`/pipelines/${pipeline.id}/forms`, 'POST', { title: 'Сайт' }, 201);
    const token = form.token || (await request(`/pipelines/${pipeline.id}/forms`)).find(f => f.id === form.id)?.token;
    const { stamp } = await request(`/public/forms/${token}`);
    await new Promise(resolve => setTimeout(resolve, 10));
    await request(`/public/forms/${token}`, 'POST', { stamp }, 201);
  } finally {
    await close();
  }
});
