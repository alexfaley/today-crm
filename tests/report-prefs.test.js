// «Отчёты» у пользователя: последние фильтры и «Мои отчёты» — у каждого свои, чужие не видны и не удаляются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('Отчёты: последние фильтры и «Мои отчёты» у каждого пользователя свои', async () => {
  const { db, base, close } = await openServer('report-prefs');
  const call = cookieClient(base, { lenient: true });
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    await call('/users', 'POST', {
      name: 'Ольга',
      email: 'o@example.test',
      password: 'olga-password',
      role_id: roleForOld(db, { role: 'member' }),
    });
    assert.equal((await call('/me/report-prefs')).state, null);
    const state = {
      tab: 'control',
      reports: { pipelines: ['1'], preset: 'week', owners: ['2'], ctl: { no_task: false } },
    };
    await call('/me/report-prefs', 'PUT', { state });
    assert.deepEqual((await call('/me/report-prefs')).state, state);
    await call('/me/report-prefs', 'PUT', { state: [1, 2] }, 400);

    const saved = await call(
      '/me/reports',
      'POST',
      { name: '  Контроль  Маши ', tab: 'control', filters: state.reports },
      201,
    );
    assert.equal(saved.name, 'Контроль Маши');
    await call('/me/reports', 'POST', { name: 'Контроль Маши', tab: 'control', filters: {} }, 409);
    await call('/me/reports', 'POST', { name: 'Плохой', tab: 'nope', filters: {} }, 400);
    await call('/me/reports', 'POST', { name: '', tab: 'ceo', filters: {} }, 400);
    await call('/me/reports', 'POST', { name: 'Журнал за неделю', tab: 'journal', filters: { period: 'week' } }, 201);
    // «Мой день» сохраняется с сотрудником и периодом
    const dayFilters = {
      pipelines: ['1'],
      day: { view: 'day', who: '2', period: 'custom', from: '2026-11-01', to: '2026-12-06' },
    };
    const mine = await call('/me/reports', 'POST', { name: 'Мой день · Маша', tab: 'day', filters: dayFilters }, 201);
    assert.deepEqual([mine.tab, mine.filters], ['day', dayFilters]);
    assert.deepEqual(
      (await call('/me/reports')).map(r => [r.name, r.tab]),
      [
        ['Журнал за неделю', 'journal'],
        ['Контроль Маши', 'control'],
        ['Мой день · Маша', 'day'],
      ],
    );
    await call(`/me/reports/${mine.id}`, 'DELETE');
    assert.equal((await call(`/me/reports/${saved.id}`, 'PATCH', { name: 'Маша: контроль' })).name, 'Маша: контроль');

    // у Ольги свои фильтры и свои отчёты
    await call('/login', 'POST', { email: 'o@example.test', password: 'olga-password' });
    assert.equal((await call('/me/report-prefs')).state, null);
    assert.deepEqual(await call('/me/reports'), []);
    await call(`/me/reports/${saved.id}`, 'DELETE', null, 404);
    await call(`/me/reports/${saved.id}`, 'PATCH', { name: 'Чужой' }, 404);

    await call('/login', 'POST', { email: 'a@example.test', password: 'passphrase-for-tests' });
    await call(`/me/reports/${saved.id}`, 'DELETE');
    assert.deepEqual(
      (await call('/me/reports')).map(r => r.name),
      ['Журнал за неделю'],
    );

    // воронка «Движение за период»: сделка создана 60 дней назад, сегодня пришла на второй этап
    const pipeline = (await call('/pipelines'))[0];
    const stages = await call('/stages?pipeline_id=' + pipeline.id);
    const open = stages.filter(st => st.kind === 'active');
    const deal = await call('/deals', 'POST', { name: 'Старая сделка', stage_id: open[0].id }, 201);
    db.prepare("UPDATE deals SET created_at=datetime('now','-60 days') WHERE id=?").run(deal.id);
    db.prepare("UPDATE deal_stage_history SET created_at=datetime('now','-60 days') WHERE deal_id=?").run(deal.id);
    await call('/deals/' + deal.id, 'PATCH', { stage_id: open[1].id });
    const day = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
    const q = `/reports?pipeline_ids=${pipeline.id}&from=${day}&to=${day}`;
    const cohort = await call(q + '&scope=new');
    assert.equal(cohort.scope, 'new');
    assert.equal(cohort.funnel.find(f => f.stage_id === open[1].id).reached, 0, 'новых лидов нет');
    const moved = await call(q);
    assert.equal(moved.scope, 'all', 'по умолчанию — все сделки');
    const second = moved.funnel.find(f => f.stage_id === open[1].id);
    assert.equal(second.reached, 1, 'сегодня пришла на второй этап');
    assert.equal(moved.funnel.find(f => f.stage_id === open[0].id).reached, 0);
    assert.ok(second.now >= 1, '«сейчас» — все сделки на этапе');
    assert.ok(moved.total.worked >= 1, 'сделка в работе за период');
    assert.equal(moved.total.leads, 0, '«Новых лидов» — по-прежнему созданные в периоде');
    const drill = await call(q + `&drill=funnel.reached.${open[1].id}`);
    assert.ok(JSON.stringify(drill).includes('Старая сделка'));
  } finally {
    await close();
  }
});
