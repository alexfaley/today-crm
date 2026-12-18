import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// Файлы у примечаний и коммуникаций: только вложения той же сделки, в ленте — вместе с записью.
test('примечание и звонок принимают файлы своей сделки и отклоняют чужие', async () => {
  const { base, close } = await openServer('record-files');
  const request = cookieClient(base);
  const upload = async dealId => {
    const response = await fetch(`${base}/attachments/deal/${dealId}`, {
      method: 'POST',
      headers: {
        Cookie: request.cookie,
        'Content-Type': 'application/octet-stream',
        'x-file-name': 'shot.png',
        'x-file-type': 'image/png',
      },
      body: Buffer.from('png'),
    });
    assert.equal(response.status, 201);
    return (await response.json()).id;
  };
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const pipeline = await request('/pipelines', 'POST', { name: 'Продажи' }, 201);
    const [stage] = await request(`/stages?pipeline_id=${pipeline.id}`);
    const deal = await request('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201);
    const other = await request('/deals', 'POST', { name: 'Другая', stage_id: stage.id }, 201);
    const own = await upload(deal.id),
      foreign = await upload(other.id);

    await request(`/deals/${deal.id}/notes`, 'POST', { body: 'Чужой файл', attachment_ids: [foreign] }, 400);
    await request(`/deals/${deal.id}/notes`, 'POST', { body: 'Со скриншотом', attachment_ids: [own] }, 201);
    const call = { kind: 'call', direction: 'outgoing', body: 'Созвонились' };
    await request(`/deals/${deal.id}/communications`, 'POST', { ...call, attachment_ids: [foreign] }, 400);
    await request(`/deals/${deal.id}/communications`, 'POST', { ...call, attachment_ids: [own] }, 201);
    await request(`/deals/${deal.id}/notes`, 'POST', { body: 'Без файлов' }, 201);

    const saved = await request(`/deals/${deal.id}`);
    assert.deepEqual(
      saved.notes.map(n => [n.body, n.attachments.map(f => f.filename)]),
      [
        ['Без файлов', []],
        ['Со скриншотом', ['shot.png']],
      ],
    );
    assert.deepEqual(
      saved.communications[0].attachments.map(f => f.id),
      [own],
    );
  } finally {
    await close();
  }
});
