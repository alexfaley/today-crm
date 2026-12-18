// Загрузка новых сделок через агента с external_id: повтор узнаётся по внешнему номеру (карта переезда
// migration_map), а не по названию. Таблица — вымышленная выгрузка ОМА: две сделки с одним названием, строка без номера,
// повтор номера внутри таблицы. Без настройки поведение прежнее: сделка с тем же названием пропускается.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImport } from './import-helpers.mjs';

const t = await setupImport('import-external-id');
const { db, run, pipeline, adminId, newRole, newUser } = t;
const { parseSettings } = await import('../server/import/settings.js');
const { mapSet } = await import('../server/migration/jobs.js');
pipeline('Продажи', [['Первичный контакт'], ['Переговоры']]);
pipeline('Партнёры', [['Новая заявка']]);

const row = (id, name, stage = 'Первичный контакт', extra = {}) => ({
  ID: id,
  'Название сделки': name,
  'Бюджет ₽': '1 000',
  'Этап сделки': stage,
  ...extra,
});
const BASE = {
  pipeline: 'Продажи',
  deal_name: '{Название сделки}',
  price: 'Бюджет ₽',
  stage: { column: 'Этап сделки', map: { переговоры: 'Переговоры' }, default: 'Первичный контакт' },
};
const WITH_ID = { ...BASE, external_id: 'ID' };
const noProblems = r => assert.deepEqual(r.problems, [], JSON.stringify(r.problems));
const dealNames = pipelineName =>
  db
    .prepare(
      'SELECT d.name FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id WHERE p.name=? AND d.deleted_at IS NULL ORDER BY d.id',
    )
    .pluck()
    .all(pipelineName);
const mapped = src => db.prepare("SELECT crm_id FROM migration_map WHERE kind='deal' AND src_id=?").pluck().get(src);

test('настройка external_id: колонка, только у new_deals', () => {
  assert.deepEqual(parseSettings('new_deals', WITH_ID).errors, []);
  assert.equal(parseSettings('new_deals', WITH_ID).settings.external_id, 'ID');
  assert.equal(parseSettings('new_deals', BASE).settings.external_id, undefined);
  for (const bad of ['', '  ', 5, ['ID'], 'x'.repeat(201)]) {
    const r = parseSettings('new_deals', { ...BASE, external_id: bad });
    assert.equal(r.settings, null, JSON.stringify(bad));
    assert.ok(
      r.errors.some(e => e.includes('«external_id»')),
      JSON.stringify(r.errors),
    );
  }
  const upd = parseSettings('update_deals', {
    find: { deal_id: 'ID', pipelines: ['Продажи'] },
    stage: 'x',
    external_id: 'ID',
  });
  assert.ok(upd.errors.some(e => e.includes('«external_id»') && e.includes('неизвестный ключ')));
});

test('без external_id — как раньше: вторая сделка с тем же названием пропускается', () => {
  const rows = [row('9001', 'Тест без номера'), row('9002', 'Тест без номера')];
  const r = run('new_deals', BASE, rows, { apply: true });
  noProblems(r);
  assert.equal(r.summary.сделок, 1);
  assert.equal(r.summary['пропущено (уже есть)'], 1);
  assert.equal(mapped('9001'), undefined, 'без настройки карта переезда не трогается');
});

test('external_id: сделки с одним названием создаются обе, номер — в карте, повтор ничего не создаёт', () => {
  const rows = [
    row('1001', 'Поставка столов'),
    row('1002', 'Поставка столов', 'Переговоры'),
    row('1003', 'Ремонт офиса'),
    row('1002', 'Повтор номера в таблице'),
    row('', 'Строка без номера'),
  ];
  const plan = run('new_deals', WITH_ID, rows);
  noProblems(plan);
  assert.equal(mapped('1001'), undefined, 'план ничего не пишет');
  const r = run('new_deals', WITH_ID, rows, { apply: true });
  noProblems(r);
  assert.deepEqual(r.summary, plan.summary);
  assert.equal(r.summary.сделок, 4);
  assert.equal(r.summary['пропущено (уже есть)'], 1, 'повтор номера 1002 внутри таблицы');
  assert.deepEqual(r.summary['по этапам'], { 'Первичный контакт': 3, Переговоры: 1 });
  assert.ok(
    r.warnings.some(w => w.includes('Строки без номера в колонке «ID»') && w.includes('5')),
    JSON.stringify(r.warnings),
  );
  assert.deepEqual(dealNames('Продажи').slice(-4), [
    'Поставка столов',
    'Поставка столов',
    'Ремонт офиса',
    'Строка без номера',
  ]);
  const ids = ['1001', '1002', '1003'].map(mapped);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 3);
  assert.equal(db.prepare('SELECT name FROM deals WHERE id=?').pluck().get(mapped('1002')), 'Поставка столов');

  // та же таблица ещё раз: всё уже есть (строка без номера — по названию)
  const again = run('new_deals', WITH_ID, rows, { apply: true });
  noProblems(again);
  assert.equal(again.summary.сделок, 0);
  assert.equal(again.summary['пропущено (уже есть)'], 5);
});

test('external_id: сделка, перенесённая переездом, — повтор в любой воронке; удалённая в корзину — создаётся заново', () => {
  // переезд из ОМА записал номер 2001 за сделкой в другой воронке
  const partner = db
    .prepare("SELECT s.id FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE p.name='Партнёры'")
    .pluck()
    .get();
  const moved = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)')
      .run('Перенесена переездом', partner, adminId).lastInsertRowid,
  );
  mapSet(db, 'deal', '2001', moved);
  const r = run('new_deals', WITH_ID, [row('2001', 'Перенесена переездом')], { apply: true });
  noProblems(r);
  assert.equal(r.summary.сделок, 0);
  assert.equal(r.summary['пропущено (уже есть)'], 1);

  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id=?").run(mapped('1003'));
  const back = run('new_deals', WITH_ID, [row('1003', 'Ремонт офиса')], { apply: true });
  noProblems(back);
  assert.equal(back.summary.сделок, 1);
  assert.notEqual(mapped('1003'), undefined);
  assert.equal(db.prepare('SELECT deleted_at FROM deals WHERE id=?').pluck().get(mapped('1003')), null);
});

test('external_id: сделка, невидимая загружающему, всё равно повтор — копии нет, о ней ничего не сказано', async () => {
  const role = await newRole({ rights: ['deals.import', 'deals.create', 'deals.edit'], deal_scope: 'own' });
  const member = await newUser(role.id);
  const before = db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
  const r = run('new_deals', WITH_ID, [row('1001', 'Поставка столов')], { user: member.id, apply: true });
  noProblems(r);
  assert.equal(r.summary.сделок, 0);
  assert.equal(r.summary['пропущено (уже есть)'], 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), before);
  // в ответе — только данные самой строки таблицы, ничего о найденной сделке CRM
  assert.deepEqual(r.samples['пропущено'], [{ строка: 1, название: 'Поставка столов', номер: '1001' }]);
});

test('external_id: номер длиннее 100 знаков — проблема строки', () => {
  const r = run('new_deals', WITH_ID, [row('9'.repeat(101), 'Длинный номер')]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0].text, /длиннее 100 знаков/);
});
