// /api/duplicates/similar с номером компании, которой роль не видит, отвечает так
// же, как с несуществующим номером: по паре «компания + имя» нельзя угадать номер скрытой компании.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { call, login, owner, newRole, newUser } = await startServer('duplicates-similar-hidden');
const role = await newRole({
  name: 'Свои контакты',
  deal_scope: 'own',
  rights: ['deals.create', 'contacts.create', 'contacts.edit'],
});
const person = await newUser(role.id);
const mine = await login(person.email);
const make = async (path, body) => {
  const r = await call(owner, 'POST', path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const hiddenCompany = await make('/companies', { name: 'Скрытая компания' });
// контакт принадлежит сотруднику (виден ему), компания — администратору (не видна)
await make('/contacts', { name: 'Пётр Сидоров', company_id: hiddenCompany.id, owner_id: person.id });
const ask = (cookie, companyId) =>
  call(
    cookie,
    'GET',
    `/duplicates/similar?kind=contact&name=${encodeURIComponent('Пётр Сидоров')}&company_id=${companyId}`,
  );

test('невидимая компания и несуществующая отвечают одинаково', async () => {
  const hidden = await ask(mine, hiddenCompany.id),
    none = await ask(mine, 99999999);
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.deepEqual(hidden.body, none.body);
  assert.deepEqual(hidden.body, []);
});

test('контроль: администратор по паре «компания + имя» находит свой дубль', async () => {
  const r = await ask(owner, hiddenCompany.id);
  assert.equal(r.status, 200);
  assert.ok(r.body.length === 1 && r.body[0].name === 'Пётр Сидоров', JSON.stringify(r.body));
});
