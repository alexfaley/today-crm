import { test } from 'node:test';
import assert from 'node:assert/strict';
import { legacyDuplicates } from './dup-legacy.mjs';
import { companyKey, emailKeys, groupDuplicates, personKey, phoneKeys, siteKey } from '../server/duplicates.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('ключи дублей: телефоны в любом написании, почта, название без формы и кавычек', () => {
  assert.deepEqual(phoneKeys('8 (900) 123-45-67, +7 900 765 43 21; 900 111 22 33'), [
    '79001234567',
    '79007654321',
    '79001112233',
  ]);
  assert.deepEqual(emailKeys(' Ivan@Example.RU, нет почты'), ['ivan@example.ru']);
  assert.equal(companyKey('ООО «Ромашка»'), 'ромашка');
  assert.equal(companyKey('"Ромашка", ооо'), 'ромашка');
  assert.equal(companyKey('ЗАО Ёлка'), companyKey('елка'));
  assert.equal(personKey('Петров Иван'), personKey('иван  петров'));
  assert.equal(siteKey('https://www.Romashka.ru/contacts'), 'romashka.ru');
  const rows = [
    { id: 1, name: 'ООО «Ромашка»', phone: '', email: '' },
    { id: 2, name: 'Ромашка', phone: '', email: '' },
    { id: 3, name: 'Лютик', phone: '+7 900 000-00-01', email: '' },
    { id: 4, name: 'Лютик и партнёры', phone: '89000000001', email: '' },
    { id: 5, name: 'Другая', phone: '', email: '' },
  ];
  assert.deepEqual(
    groupDuplicates('company', rows).map(group => group.ids),
    [
      [3, 4],
      [1, 2],
    ],
  );
  assert.deepEqual(
    groupDuplicates('company', rows, new Map(), new Set(['3:4'])).map(group => group.ids),
    [[1, 2]],
  );
});

// Слияние: всё связанное переезжает к главной записи, отмена возвращает как было.
test('слияние контактов переносит сделки, задачи, примечания; «Отменить» и откат из истории', async () => {
  const { db, base, close } = await openServer('dupes');
  const request = cookieClient(base);
  const row = id => db.prepare('SELECT * FROM contacts WHERE id=?').get(id);
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const [pipeline] = await request('/pipelines');
    const [stage] = await request('/stages?pipeline_id=' + pipeline.id);
    const a = (await request('/contacts', 'POST', { name: 'Иван Петров', phone: '8 900 111-22-33' }, 201)).id;
    // b — накопленный дубль a (заведён до защиты от дублей)
    const b = (
      await legacyDuplicates(db, () =>
        request(
          '/contacts',
          'POST',
          { name: 'Петров Иван', phone: '+7 (900) 111 22 33', email: 'ivan@example.ru', tags: 'VIP' },
          201,
        ),
      )
    ).id;
    const other = (await request('/contacts', 'POST', { name: 'Анна', phone: '+7 900 999 00 00' }, 201)).id;
    const deal = (await request('/deals', 'POST', { name: 'Сделка Ивана', stage_id: stage.id, contact_id: b }, 201)).id;
    const task = (await request('/tasks', 'POST', { title: 'Позвонить Ивану', contact_id: b }, 201)).id;
    await request(`/entity-notes/contact/${b}`, 'POST', { body: 'Любит звонки утром' }, 201);

    // найдено и предупреждение при создании
    const groups = await request('/duplicates?kind=contact');
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].ids, [a, b]);
    assert.deepEqual(groups[0].reasons, ['тот же телефон']);
    assert.equal(groups[0].items.find(item => item.id === b).deals_count, 1);
    const similar = await request('/duplicates/similar?kind=contact&phone=' + encodeURIComponent('89001112233'));
    assert.deepEqual(
      similar.map(item => item.id),
      [a, b],
    );

    // слияние b → a: телефон и почта вместе, теги от b
    const values = {
      name: 'Иван Петров',
      company_id: null,
      owner_id: row(a).owner_id,
      phone: '8 900 111-22-33',
      email: 'ivan@example.ru',
      position: '',
      notes: '',
      tags: 'VIP',
    };
    const merged = await request('/merge', 'POST', { kind: 'contact', target_id: a, source_ids: [b], values });
    assert.equal(merged.undo.label, 'Контакты объединены: 2');
    assert.equal(row(b).merged_into, a);
    assert.ok(row(b).deleted_at);
    assert.equal(row(a).email, 'ivan@example.ru');
    assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').get(deal).contact_id, a);
    assert.equal(db.prepare('SELECT contact_id FROM tasks WHERE id=?').get(task).contact_id, a);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM entity_notes WHERE entity_type='contact' AND entity_id=?").get(a).n,
      1,
    );
    assert.deepEqual(
      db
        .prepare('SELECT contact_id FROM deal_contacts WHERE deal_id=?')
        .all(deal)
        .map(link => link.contact_id),
      [a],
    );
    assert.equal((await request('/duplicates?kind=contact')).length, 0);
    assert.equal((await request('/trash/entities?kind=contact')).length, 0);

    // «Отменить» сразу после слияния
    await request('/undo/' + merged.undo.token, 'POST');
    assert.equal(row(b).deleted_at, null);
    assert.equal(row(b).merged_into, null);
    assert.equal(row(a).email, '');
    assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').get(deal).contact_id, b);
    assert.equal(db.prepare('SELECT contact_id FROM tasks WHERE id=?').get(task).contact_id, b);
    assert.deepEqual(
      db
        .prepare('SELECT contact_id FROM deal_contacts WHERE deal_id=?')
        .all(deal)
        .map(link => link.contact_id),
      [b],
    );

    // снова слили — откат из истории
    const again = await request('/merge', 'POST', { kind: 'contact', target_id: a, source_ids: [b], values });
    const [last] = await request('/merges?kind=contact');
    assert.equal(last.id, again.id);
    await request(`/merges/${again.id}/undo`, 'POST');
    await request(`/merges/${again.id}/undo`, 'POST', undefined, 410);
    assert.equal(row(b).deleted_at, null);

    // «это разные» — группа больше не показывается; чужие и неверные запросы отклоняются
    await request('/duplicates/dismiss', 'POST', { kind: 'contact', ids: [a, b] });
    assert.equal((await request('/duplicates?kind=contact')).length, 0);
    await request('/merge', 'POST', { kind: 'contact', target_id: a, source_ids: [a], values }, 400);
    await request('/merge', 'POST', { kind: 'contact', target_id: a, source_ids: [999], values }, 404);
    await request(
      '/merge',
      'POST',
      { kind: 'contact', target_id: a, source_ids: [other], values: { ...values, name: '' } },
      400,
    );

    // входящая заявка находит контакт по телефону в другом написании и компанию без «ООО» — дубль не появляется
    const incoming = await request(
      '/inbox',
      'POST',
      {
        pipeline_id: pipeline.id,
        title: 'Заявка с сайта',
        contact_name: 'Иван',
        company_name: 'ООО «Лютик»',
        phone: '+7 (900) 999-00-00',
      },
      201,
    );
    const lutik = (await request('/companies', 'POST', { name: 'Лютик' }, 201)).id;
    const accepted = await request(`/inbox/${incoming.id}/accept`, 'POST', { stage_id: stage.id });
    const fromInbox = db.prepare('SELECT contact_id,company_id FROM deals WHERE id=?').get(accepted.deal_id);
    assert.deepEqual(fromInbox, { contact_id: other, company_id: lutik });

    // компании: «ООО «Ромашка»» и «Ромашка» — одна компания; её контакты переезжают к главной
    const c1 = (await request('/companies', 'POST', { name: 'ООО «Ромашка»' }, 201)).id;
    const c2 = (await request('/companies', 'POST', { name: 'Ромашка', website: 'romashka.ru' }, 201)).id;
    const worker = (await request('/contacts', 'POST', { name: 'Сотрудник', company_id: c2 }, 201)).id;
    const [companies] = await request('/duplicates?kind=company');
    assert.deepEqual(companies.ids, [c1, c2]);
    assert.deepEqual(companies.reasons, ['похожее название']);
    const company = await request('/merge', 'POST', {
      kind: 'company',
      target_id: c1,
      source_ids: [c2],
      values: {
        name: 'ООО «Ромашка»',
        owner_id: null,
        website: 'romashka.ru',
        address: '',
        phone: '',
        email: '',
        notes: '',
        tags: '',
      },
    });
    assert.equal(row(worker).company_id, c1);
    await request('/undo/' + company.undo.token, 'POST');
    assert.equal(row(worker).company_id, c2);
  } finally {
    await close();
  }
});
