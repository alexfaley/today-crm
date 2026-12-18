// «Журнал действий» в «Отчётах»: фильтры по сотруднику, дням и времени суток (Москва), типам и людям;
// сводка дня — первое и последнее действие, самая длинная пауза в рабочее время, время в CRM и минуты без действий;
// сотрудник с доступом «свои сделки» видит только свои действия.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('Журнал действий: фильтры, сводка дня и время в CRM', async () => {
  const { db, base, close } = await openServer('journal');
  // ответ целиком (данные и X-Total-Count); без expected годится любой успешный статус
  const client = cookieClient(base, { lenient: true });
  const call = (path, method, body, expected) => client.full(path, method, body, expected);
  const { roleForOld } = await import('../server/access/migrate.js');
  const get = async path => (await call(path)).data;
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    const petr = (
      await call('/users', 'POST', {
        name: 'Пётр',
        email: 'p@example.test',
        password: 'petr-password',
        role_id: roleForOld(db, { role: 'member' }),
      })
    ).data;
    const olga = (
      await call('/users', 'POST', {
        name: 'Ольга',
        email: 'o@example.test',
        password: 'olga-password',
        role_id: roleForOld(db, { role: 'member' }),
      })
    ).data;
    const stage = db.prepare('SELECT id,pipeline_id FROM stages ORDER BY id LIMIT 1').get();
    const deal = db
      .prepare("INSERT INTO deals (name,stage_id,owner_id) VALUES ('Сделка журнала',?,?)")
      .run(stage.id, petr.id).lastInsertRowid;
    const contact = db.prepare("INSERT INTO contacts (name) VALUES ('Контакт журнала')").run().lastInsertRowid;
    db.exec('DELETE FROM activity; DELETE FROM entity_activity; DELETE FROM deal_communications');
    const act = (user, event, at) =>
      db.prepare('INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,?,?)').run(deal, user, event, at);
    // вторник; время в базе — UTC, по Москве +3 часа
    act(petr.id, 'Этап изменён: В работе', '2026-11-24 07:05:00'); // 10:05
    db.prepare(
      "INSERT INTO deal_stage_history (deal_id,from_stage_name,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,'Новая',?,?,'В работе',?,'2026-11-24 07:05:01')",
    ).run(deal, stage.pipeline_id, stage.id, petr.id);
    act(petr.id, 'Задача создана', '2026-11-24 07:20:00'); // 10:20
    act(petr.id, 'Задача выполнена: позвонить', '2026-11-24 10:40:00'); // 13:40
    act(null, 'Триггер: письмо', '2026-11-24 08:00:00');
    act(olga.id, 'Добавлена заметка', '2026-11-24 12:00:00'); // 15:00
    act(olga.id, 'Этап изменён: В работе → Успех', '2026-11-25 12:00:00'); // среда
    db.prepare(
      "INSERT INTO entity_activity (entity_type,entity_id,user_id,event,created_at) VALUES ('contact',?,?,'Контакт создан','2026-11-24 12:30:00')",
    ).run(contact, olga.id);
    db.prepare(
      "INSERT INTO deal_communications (deal_id,user_id,kind,direction,subject,body,created_at) VALUES (?,?,'call','outgoing','Обсудили договор','', '2026-11-24 12:40:00')",
    ).run(deal, olga.id);
    // Пётр был в CRM 07:05–07:24 и 09:00–09:09 UTC (30 минут), действий в 07:10–07:19 и 09:00–09:09 не было
    const seen = db.prepare('INSERT INTO user_presence (user_id,minute) VALUES (?,?)');
    for (let m = 5; m < 25; m++) seen.run(petr.id, `2026-11-24 07:${String(m).padStart(2, '0')}`);
    for (let m = 0; m < 10; m++) seen.run(petr.id, `2026-11-24 09:0${m}`);

    const day = 'from=2026-11-24&to=2026-11-24';
    const all = await call(`/reports/journal?${day}`);
    assert.equal(all.total, 7, 'за день: шесть действий людей и триггер');
    assert.equal(all.data[0].type, 'call');
    assert.match(all.data[0].event, /^Исходящий звонок: Обсудили договор/);
    assert.equal(all.data.find(i => i.entity_type === 'contact').entity_name, 'Контакт журнала');
    assert.equal((await call(`/reports/journal?${day}&people=1`)).total, 6, '«Только люди» убирает триггер');
    const petrDay = await call(`/reports/journal?${day}&user_ids=${petr.id}`);
    assert.equal(petrDay.total, 3);
    assert.equal(
      petrDay.data.find(i => i.type === 'stage').event,
      'Этап изменён: Новая → В работе',
      'из какого этапа — из истории этапов сделки',
    );
    assert.equal(
      (await call(`/reports/journal?${day}&time_from=13:00&time_to=14:00`)).total,
      1,
      'время суток по Москве',
    );
    assert.equal((await call(`/reports/journal?from=2026-11-24&to=2026-11-25&types=stage`)).total, 2);
    assert.equal((await call(`/reports/journal?${day}&types=task_new,task_done`)).total, 2);
    assert.equal((await call(`/reports/journal?${day}&q=${encodeURIComponent('договор')}`)).total, 1);
    assert.equal(
      (await call(`/reports/journal?${day}&q=${encodeURIComponent('ЖУРНАЛА сделка')}`)).total,
      6,
      'кириллица без учёта регистра, слова в любом порядке',
    );
    assert.equal(
      (await call(`/reports/journal?${day}&pipeline_ids=${stage.pipeline_id}`)).total,
      6,
      'контакт без воронки',
    );
    await call('/reports/journal?from=2026-11-25&to=2026-11-24', 'GET', null, 400);
    await call('/reports/journal?time_from=25:00', 'GET', null, 400);

    const summary = await get(`/reports/journal/summary?${day}&user_ids=${petr.id}`);
    const p = summary.users[0];
    assert.equal(p.actions, 3);
    assert.equal(p.first_at, '2026-11-24T07:05:00.000Z');
    assert.equal(p.last_at, '2026-11-24T10:40:00.000Z');
    assert.equal(p.longest_pause_min, 320, 'с 13:40 до конца рабочего дня в 19:00');
    assert.equal(p.longest_pause_from, '13:40');
    assert.equal(p.by_type.stage, 1);
    assert.equal(p.presence_min, 30);
    assert.equal(p.idle_min, 20);
    assert.equal(p.active_hours, 2);
    assert.equal(p.hours[10].actions, 2);
    assert.equal(p.hours[10].presence, 20);
    assert.equal(p.hours[12].presence, 10);
    // до начала рабочего дня пауза не считается: сейчас 09:30 по Москве, действий ещё нет
    const { journalSummary } = await import('../server/journal.js');
    const early = journalSummary(
      db,
      { from: '2026-11-24', to: '2026-11-24', user_ids: String(petr.id) },
      {
        users: [petr],
        settings: { work_start: '10:00', work_end: '19:00', work_days: [1, 2, 3, 4, 5] },
        scope: { userIds: null, where: "j.entity_type NOT IN ('role','user')", params: {} },
        now: Date.parse('2026-11-24T06:30:00Z'),
      },
    );
    assert.equal(early.users[0].longest_pause_min, 0);
    const team = await get(`/reports/journal/summary?${day}`);
    assert.deepEqual(
      team.users.map(u => [u.name, u.actions]),
      [
        ['Ольга', 3],
        ['Пётр', 3],
      ],
      'по всем: только те, кто что-то делал или был в CRM; триггер в сводку не идёт',
    );

    // отметка присутствия
    await call('/me/presence', 'POST');
    await call('/me/presence', 'POST');
    assert.equal(
      db.prepare('SELECT count(*) n FROM user_presence WHERE user_id=1').get().n,
      1,
      'одна минута — одна отметка',
    );

    // сотрудник с доступом «свои сделки» видит только себя
    await call(`/users/${olga.id}`, 'PATCH', {
      role_id: roleForOld(db, { role: 'member', deal_access: 'own', task_access: 'own' }),
    });
    await call('/login', 'POST', { email: 'o@example.test', password: 'olga-password' });
    // и только о видимых ей записях: заметка и звонок в сделке Петра скрыты, контакт («База») виден
    const own = await call(`/reports/journal?${day}&user_ids=${petr.id}`);
    assert.equal(own.total, 1);
    assert.ok(own.data.every(i => i.user_id === olga.id));
    assert.deepEqual(
      own.data.map(i => [i.entity_type, i.event]),
      [['contact', 'Контакт создан']],
    );
    assert.deepEqual(
      (await get(`/reports/journal/summary?${day}`)).users.map(u => u.name),
      ['Ольга'],
    );
  } finally {
    await close();
  }
});
