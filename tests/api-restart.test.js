// Данные и права, записанные через API, переживают перезапуск: база открывается заново с тем же файлом.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { peek, startApi, uniq } from './api-harness.mjs';

const api = await startApi('restart');
const { admin, db } = api;

test('после перезапуска на месте группа, сделка, причина отказа, запрет роли, задача на весь день и закреплённая заметка', async () => {
  const groupName = uniq('Account Executives');
  const group = await admin.post('/user-groups', { name: groupName }, 201);

  const denied = { deal: { create: true, edit: true, delete: false, export: true } };
  const staff = await api.addMember('Без удаления', {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
    permissions_json: JSON.stringify(denied),
  });
  const dealName = uniq('Pilot');
  const deal = await admin.post('/deals', { name: dealName, stage_id: api.stages[0].id, owner_id: api.owner.id }, 201);
  const sibling = await admin.post(
    '/deals',
    { name: uniq('Follow-up'), stage_id: api.stages[0].id, owner_id: api.owner.id },
    201,
  );
  await admin.patch(`/deals/${sibling.id}`, { stage_id: api.lostStage.id, loss_reason: 'Долго не отвечает' });
  const task = await admin.post(
    '/tasks',
    {
      title: uniq('Timed meeting'),
      deal_id: deal.id,
      due_at: '2026-10-20T10:00:00.000Z',
      duration_minutes: 45,
      all_day: false,
    },
    201,
  );
  await admin.patch(`/tasks/${task.id}`, { due_at: '2026-10-21T20:59:00.000Z', duration_minutes: 0, all_day: true });
  const note = await admin.post(`/deals/${deal.id}/notes`, { body: 'Call next week' }, 201);
  await admin.patch(`/deals/${deal.id}/notes/${note.id}`, { pinned: true });
  await admin.post('/logout');
  await admin.get(`/deals/${deal.id}`, 401);

  db.close();
  const { createDb } = await import('../server/db.js');
  const databaseFile = process.env.DATABASE_PATH;
  const reopened = createDb(databaseFile);
  try {
    assert.equal(peek(reopened, 'SELECT name FROM deals WHERE id=?', deal.id).name, dealName);
    assert.equal(peek(reopened, 'SELECT name FROM user_groups WHERE id=?', group.id).name, groupName);
    const rights = peek(
      reopened,
      'SELECT r.rights_json FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
      staff.user.id,
    ).rights_json;
    assert.equal(JSON.parse(rights).includes('deals.delete'), false);
    assert.equal(peek(reopened, 'SELECT all_day FROM tasks WHERE id=?', task.id).all_day, 1);
    assert.equal(
      peek(reopened, 'SELECT loss_reason FROM deals WHERE id=?', sibling.id).loss_reason,
      'Долго не отвечает',
    );
    assert.equal(peek(reopened, 'SELECT pinned FROM notes WHERE id=?', note.id).pinned, 1);
  } finally {
    reopened.close();
  }
});
