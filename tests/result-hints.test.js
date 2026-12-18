// Подсказки результата задачи: до трёх самых частых своих ответов для этого типа задачи
// за 90 дней, ответ встречался хотя бы дважды; чужие ответы не видны. Серый хвост — лучший ответ, начинающийся
// с набранного.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ghostTail, matchHint } from '../src/result-hints.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('серый хвост: лучший ответ по началу набранного, без учёта регистра', () => {
  const hints = ['Не дозвонился', 'Перезвонить завтра', 'Перенесли встречу'];
  assert.equal(matchHint(hints, ''), 'Не дозвонился');
  assert.equal(matchHint(hints, 'пер'), 'Перезвонить завтра');
  assert.equal(matchHint(hints, 'Перен'), 'Перенесли встречу');
  assert.equal(matchHint(hints, 'Договорились'), null);
  assert.equal(matchHint(hints, 'Не дозвонился'), null, 'набрано целиком — подсказывать нечего');
  assert.equal(matchHint([], ''), null);
  assert.equal(ghostTail('Перезвонить завтра', 'пер'), 'езвонить завтра');
  assert.equal(ghostTail(null, 'пер'), '');
  assert.equal(matchHint(hints, 'Не дозвонился\nещё'), null, 'многострочный текст не достраиваем');
});

test('сервер: свои частые ответы этого типа за 90 дней, не меньше двух раз, не больше трёх', async () => {
  const { db, base, close } = await openServer('result-hints');
  const call = cookieClient(base, { lenient: true });
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    await call('/users', 'POST', {
      name: 'Ольга',
      email: 'o@example.test',
      password: 'olga-password',
      role_id: roleForOld(db, { role: 'admin' }),
    });
    const me = db.prepare("SELECT id FROM users WHERE email='a@example.test'").get().id;
    const olga = db.prepare("SELECT id FROM users WHERE email='o@example.test'").get();
    const done = (owner, type, result, daysAgo = 1) =>
      db
        .prepare(
          "INSERT INTO tasks (title,task_type,owner_id,completed_at,completion_result) VALUES ('x',?,?,datetime('now',?),?)",
        )
        .run(type, owner, `-${daysAgo} days`, result);
    for (let i = 0; i < 5; i++) done(me, 'Связаться', 'Не дозвонился');
    for (let i = 0; i < 3; i++) done(me, 'Связаться', ' перезвонить завтра ');
    done(me, 'Связаться', 'Перезвонить завтра');
    for (let i = 0; i < 2; i++) done(me, 'Связаться', 'Ждёт решения');
    for (let i = 0; i < 2; i++) done(me, 'Связаться', 'Отправил КП'); // четвёртый по частоте — не попадает
    done(me, 'Связаться', 'Один раз'); // один раз — не подсказка
    for (let i = 0; i < 6; i++) done(me, 'Связаться', 'Давно', 120); // старше 90 дней
    for (let i = 0; i < 6; i++) done(me, 'КП', 'Другой тип');
    for (let i = 0; i < 6; i++) done(me, 'Связаться', ''); // пустой результат
    for (let i = 0; i < 9; i++) done(olga.id, 'Связаться', 'Чужой ответ');
    const { hints } = await call('/tasks/result-hints?type=' + encodeURIComponent('Связаться'));
    assert.equal(hints.length, 3);
    assert.equal(hints[0], 'Не дозвонился');
    assert.equal(hints[1].toLowerCase().trim(), 'перезвонить завтра', 'регистр и пробелы — один ответ');
    assert.ok(['Ждёт решения', 'Отправил КП'].includes(hints[2]));
    assert.deepEqual((await call('/tasks/result-hints?type=' + encodeURIComponent('КП'))).hints, ['Другой тип']);
    assert.deepEqual((await call('/tasks/result-hints?type=' + encodeURIComponent('Встреча'))).hints, []);
  } finally {
    await close();
  }
});
