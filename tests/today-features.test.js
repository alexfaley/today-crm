import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('today CRM: этап вставляется на место и удаляется с переносом сделок, задача хранит файлы', async () => {
  const { db, base, close } = await openServer('features');
  const request = cookieClient(base);
  try {
    // строгий CSP из приложения: только свои скрипты и стили, без встраивания в чужие страницы
    const page = await fetch(base.replace(/\/api$/, '/'));
    const csp = page.headers.get('content-security-policy') || '';
    for (const rule of [
      "script-src 'self'",
      "style-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ])
      assert.ok(csp.includes(rule), `CSP без ${rule}: ${csp}`);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));

    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    const pipeline = (await request('/pipelines'))[0];
    const active = async () => (await request(`/stages?pipeline_id=${pipeline.id}`)).filter(s => s.kind === 'active');
    const before = await active();

    // вставка между первым и вторым этапом
    const inserted = await request(
      '/stages',
      'POST',
      { pipeline_id: pipeline.id, name: 'Новый этап', position: 1 },
      201,
    );
    const after = await active();
    assert.equal(after.length, before.length + 1);
    assert.equal(after[1].id, inserted.id);
    assert.equal(after[0].id, before[0].id);
    assert.equal(after[2].id, before[1].id);
    await request('/stages', 'POST', { pipeline_id: pipeline.id, name: 'Лишний', position: 99 }, 400);

    // удаление: со сделками без цели — 409, с целью — перенос и история
    const deal = await request('/deals', 'POST', { name: 'Сделка на этапе', stage_id: inserted.id }, 201);
    await request(`/stages/${inserted.id}`, 'DELETE', null, 409);
    await request(`/stages/${inserted.id}?move_to=${before[0].id}`, 'DELETE');
    assert.equal((await request(`/deals/${deal.id}`)).stage_id, before[0].id);
    const history = db
      .prepare('SELECT from_stage_name,to_stage_id FROM deal_stage_history WHERE deal_id=? ORDER BY id')
      .all(deal.id);
    assert.equal(history.at(-1).from_stage_name, 'Новый этап');
    assert.equal((await active()).length, before.length);
    const lost = (await request(`/stages?pipeline_id=${pipeline.id}`)).find(s => s.kind === 'lost');
    await request(`/stages/${lost.id}`, 'DELETE', null, 400);

    // место карточки в столбце: пишется, дату изменения не трогает
    const updatedBefore = (await request(`/deals/${deal.id}`)).updated_at;
    await request(`/deals/${deal.id}/position`, 'PUT', { board_position: -12.5 });
    const placed = await request(`/deals/${deal.id}`);
    assert.equal(placed.board_position, -12.5);
    assert.equal(placed.updated_at, updatedBefore);
    await request(`/deals/${deal.id}/position`, 'PUT', { board_position: 'x' }, 400);

    // поиск по всем полям: телефон контакта в любом написании, текст примечания
    const person = await request('/contacts', 'POST', { name: 'Поисковый Контакт', phone: '+7 915 256-44-54' }, 201);
    const found = await request(
      '/deals',
      'POST',
      { name: 'Сделка для поиска', stage_id: before[0].id, contact_id: person.id },
      201,
    );
    await request(`/deals/${found.id}/notes`, 'POST', { body: 'ждёт концепцию зеленого цвета' }, 201);
    assert.ok(
      (await request(`/deals?pipeline_id=${pipeline.id}&q=${encodeURIComponent('9152564454')}`)).some(
        d => d.id === found.id,
      ),
    );
    assert.ok(
      (await request(`/deals?pipeline_id=${pipeline.id}&q=${encodeURIComponent('зеленого')}`)).some(
        d => d.id === found.id,
      ),
    );
    assert.ok(
      !(await request(`/deals?pipeline_id=${pipeline.id}&q=${encodeURIComponent('нет такого текста')}`)).some(
        d => d.id === found.id,
      ),
    );
    assert.equal((await request(`/search?q=${encodeURIComponent('915 256-44')}`)).contacts[0].id, person.id);

    // задача с файлом сделки
    const upload = await request(
      `/attachments/deal/${deal.id}`,
      'POST',
      // настоящий PNG 1×1: картинки сервер пересохраняет (server/image-clean.js)
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
      201,
      {
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent('screen.png'),
        'x-file-type': 'image/png',
      },
      true,
    );
    const other = await request('/deals', 'POST', { name: 'Чужая', stage_id: before[0].id }, 201);
    await request('/tasks', 'POST', { title: 'Чужой файл', deal_id: other.id, attachment_ids: [upload.id] }, 400);
    await request(
      '/tasks',
      'POST',
      {
        title: 'Посмотреть скриншот',
        deal_id: deal.id,
        attachment_ids: [upload.id],
        due_at: new Date().toISOString(),
        all_day: true,
      },
      201,
    );

    // важная задача: отметка при создании, снятие и возврат через PATCH, запись в истории сделки
    const vip = await request(
      '/tasks',
      'POST',
      { title: 'Важный звонок', deal_id: deal.id, important: true, due_at: new Date().toISOString(), all_day: true },
      201,
    );
    const plain = await request(
      '/tasks',
      'POST',
      { title: 'Обычная', deal_id: deal.id, due_at: new Date().toISOString(), all_day: true },
      201,
    );
    const findTask = async id => (await request('/tasks?state=all')).find(t => t.id === id);
    assert.equal((await findTask(vip.id)).important, 1);
    assert.equal((await findTask(plain.id)).important, 0);
    await request(`/tasks/${vip.id}`, 'PATCH', { important: false });
    assert.equal((await findTask(vip.id)).important, 0);
    await request(`/tasks/${vip.id}`, 'PATCH', { title: 'Важный звонок, уточнили' });
    assert.equal((await findTask(vip.id)).important, 0, 'правка без important не меняет отметку');
    await request(`/tasks/${vip.id}`, 'PATCH', { important: true });
    assert.equal((await findTask(vip.id)).important, 1);
    assert.ok(db.prepare("SELECT 1 FROM activity WHERE deal_id=? AND event='Задача отмечена важной'").get(deal.id));

    // важное у звонка, письма, сообщения: отметка при создании и переключение; несуществующая сделка — 404
    const call = await request(
      `/deals/${deal.id}/communications`,
      'POST',
      { kind: 'call', direction: 'outgoing', body: 'Договорились о встрече', important: true },
      201,
    );
    const mail = await request(
      `/deals/${deal.id}/communications`,
      'POST',
      { kind: 'email', direction: 'incoming', subject: 'КП', body: 'Прислали КП' },
      201,
    );
    const comms = async () => (await request(`/deals/${deal.id}`)).communications;
    assert.equal((await comms()).find(c => c.id === call.id).important, 1);
    assert.equal((await comms()).find(c => c.id === mail.id).important, 0);
    await request(`/deals/${deal.id}/communications/${mail.id}`, 'PATCH', { important: true });
    assert.equal((await comms()).find(c => c.id === mail.id).important, 1);
    await request(`/deals/${deal.id}/communications/${mail.id}`, 'PATCH', { important: 'да' }, 400);
    await request(`/deals/${deal.id}/communications/999999`, 'PATCH', { important: false }, 404);
    await request(
      '/deals/999999/communications',
      'POST',
      { kind: 'call', direction: 'outgoing', body: 'В никуда' },
      404,
    );

    // массовая задача на сделки: ответственному каждой сделки, тип, время, «важная»; массово «важная» у задач
    const dealA = await request('/deals', 'POST', { name: 'Массовая А', stage_id: before[0].id }, 201);
    const dealB = await request('/deals', 'POST', { name: 'Массовая Б', stage_id: before[0].id }, 201);
    const due = new Date(Date.now() + 86400000).toISOString();
    await request('/deals/bulk', 'POST', {
      action: 'task',
      ids: [dealA.id, dealB.id],
      title: 'Пингануть',
      task_type: 'пинг',
      due_at: due,
      all_day: false,
      duration_minutes: 0,
      important: true,
      owner_mode: 'deal',
    });
    const made = db.prepare("SELECT * FROM tasks WHERE title='Пингануть' ORDER BY id").all();
    assert.equal(made.length, 2);
    assert.ok(made.every(t => t.task_type === 'пинг' && t.important === 1 && t.all_day === 0 && t.created_by));
    assert.deepEqual(
      made.map(t => t.deal_id),
      [dealA.id, dealB.id],
    );
    await request(
      '/deals/bulk',
      'POST',
      { action: 'task', ids: [dealA.id], title: 'Без срока', due_at: 'не дата' },
      400,
    );
    await request('/tasks/bulk', 'POST', { ids: made.map(t => t.id), action: 'important', important: false });
    assert.ok(
      db
        .prepare("SELECT important FROM tasks WHERE title='Пингануть'")
        .all()
        .every(t => t.important === 0),
    );
    await request('/tasks/bulk', 'POST', { ids: made.map(t => t.id), action: 'important', important: 'да' }, 400);
    const task = (await request(`/deals/${deal.id}`)).tasks.find(t => t.title === 'Посмотреть скриншот');
    // просмотр картинок без скачивания: PNG — inline со строгим CSP, SVG — нельзя, без входа — 401
    const view = await fetch(`${base}/attachments/${upload.id}/view`, { headers: { Cookie: request.cookie } });
    assert.equal(view.status, 200);
    assert.equal(view.headers.get('content-type'), 'image/png');
    assert.match(view.headers.get('content-disposition'), /^inline/);
    assert.match(view.headers.get('content-security-policy'), /sandbox/);
    const svg = await request(
      `/attachments/deal/${deal.id}`,
      'POST',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      201,
      { 'Content-Type': 'application/octet-stream', 'x-file-name': 'x.svg', 'x-file-type': 'image/svg+xml' },
      true,
    );
    assert.equal(
      (await fetch(`${base}/attachments/${svg.id}/view`, { headers: { Cookie: request.cookie } })).status,
      415,
    );
    // текст с пометкой «картинка PNG» — обычный файл: тип берётся по содержимому, показать нельзя
    const fake = await request(
      `/attachments/deal/${deal.id}`,
      'POST',
      Buffer.from('<html><script>alert(1)</script></html>'),
      201,
      { 'Content-Type': 'application/octet-stream', 'x-file-name': 'fake.png', 'x-file-type': 'image/png' },
      true,
    );
    assert.equal(
      (await fetch(`${base}/attachments/${fake.id}/view`, { headers: { Cookie: request.cookie } })).status,
      415,
    );
    assert.equal((await fetch(`${base}/attachments/${upload.id}/view`)).status, 401);

    // задачу можно закрыть без результата
    await request(`/tasks/${task.id}`, 'PATCH', { completed: true, result: '' });
    const closed = (await request(`/deals/${deal.id}`)).tasks.find(t => t.id === task.id);
    assert.ok(closed.completed_at);
    assert.equal(closed.completion_result, '');
    assert.deepEqual(
      task.attachments.map(f => f.filename),
      ['screen.png'],
    );
  } finally {
    await close();
  }
});
