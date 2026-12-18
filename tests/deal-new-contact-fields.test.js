// POST /api/deals/:id/contacts/new пишет свои поля контакта по тем же правилам,
// что PUT /api/custom-fields/:id/values: поле «Только из API» закрыто и браузеру, и личному ключу; ничего не записано —
// ни контакта, ни связи со сделкой.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { db, call, login, owner, newRole, newUser, newPipeline, newDeal } = await startServer('deal-new-contact-fields');
const pipe = await newPipeline('Воронка полей');
const role = await newRole({
  name: 'Менеджер контактов',
  deal_scope: 'all',
  rights: ['deals.create', 'deals.edit', 'contacts.create', 'contacts.edit', 'api.mcp'],
});
const person = await newUser(role.id);
const mine = await login(person.email);
const dealId = newDeal('Сделка полей', pipe.active, person.id);
const field = async (name, extra = {}) => {
  const r = await call(owner, 'POST', '/custom-fields', { entity_type: 'contact', name, field_type: 'text', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
};
const open = await field('Обычное поле');
const apiOnly = await field('Только из API', { api_only: true });
const count = () => db.prepare("SELECT COUNT(*) FROM contacts WHERE name LIKE 'Новый%'").pluck().get();

test('поле «Только из API» в новом контакте сделки — 403, ничего не создано', async () => {
  const before = count();
  const r = await call(mine, 'POST', `/deals/${dealId}/contacts/new`, {
    name: 'Новый Один',
    custom: { [open]: 'видно', [apiOnly]: 'подмена' },
  });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(count(), before);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deal_contacts WHERE deal_id=?').pluck().get(dealId), 0);
  const stored = db.prepare('SELECT COUNT(*) FROM custom_field_values WHERE field_id=?').pluck().get(apiOnly);
  assert.equal(stored, 0);
});

test('обычное поле пишется, как раньше', async () => {
  const r = await call(mine, 'POST', `/deals/${dealId}/contacts/new`, {
    name: 'Новый Два',
    custom: { [open]: 'видно' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const value = db
    .prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?')
    .pluck()
    .get(open, r.body.id);
  assert.equal(value, 'видно');
});
