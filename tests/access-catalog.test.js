import test from 'node:test';
import assert from 'node:assert/strict';
import { RIGHTS, ALL_RIGHTS, isRight, guestAllowed, rightTitle } from '../server/access/catalog.js';

test('каталог: коды из проекта, без повторов, гостю — только просмотр и четыре отчёта', () => {
  assert.equal(new Set(ALL_RIGHTS).size, ALL_RIGHTS.length);
  assert.ok(ALL_RIGHTS.includes('deals.delete') && ALL_RIGHTS.includes('api.mcp'));
  assert.equal(isRight('deal.delete'), false);
  assert.deepEqual(
    RIGHTS.filter(r => r.guest)
      .map(r => r.code)
      .sort(),
    [
      'reports.ceo',
      'reports.compare',
      'reports.control',
      'reports.rop',
      'see.contact_details',
      'see.files',
      'see.notes',
    ],
  );
  for (const r of RIGHTS) assert.ok(r.title && r.section, r.code);
});

test('каталог: guestAllowed, неизменяемость, порядок', () => {
  assert.equal(guestAllowed('see.files'), true);
  assert.equal(guestAllowed('deals.edit'), false);
  assert.equal(guestAllowed('нет.такого'), false);
  assert.equal(isRight('api.personal'), true);
  assert.equal(ALL_RIGHTS.length, 34);
  assert.deepEqual(
    ALL_RIGHTS,
    RIGHTS.map(r => r.code),
  );
  assert.ok(Object.isFrozen(ALL_RIGHTS) && Object.isFrozen(RIGHTS) && Object.isFrozen(RIGHTS[0]));
});

// полное название — для журнала и подсказок, короткое — подпись кнопки на экране «Роли»
test('каталог: у каждого права название и короткая подпись, кавычки-ёлочки', () => {
  for (const r of RIGHTS) {
    assert.ok(typeof r.title === 'string' && r.title.trim(), r.code);
    assert.ok(typeof r.short === 'string' && r.short.trim(), r.code);
    assert.ok(!/[„“”]/.test(r.title) && !/[„“”]/.test(r.short), r.code + ': ' + r.title);
  }
  assert.equal(rightTitle('reports.rop'), 'Отчёт «Руководителю продаж»');
  assert.equal(rightTitle('reports.control'), 'Отчёт «Контроль менеджера»');
  assert.equal(rightTitle('deals.delete'), 'Удалять сделки');
  // чужого кода в каталоге нет — в строку журнала он попадает как есть
  assert.equal(rightTitle('нет.такого'), 'нет.такого');
  const short = Object.fromEntries(RIGHTS.map(r => [r.code, r.short]));
  assert.deepEqual(
    ['reports.day', 'reports.ceo', 'reports.rop', 'reports.compare', 'reports.control', 'reports.journal'].map(
      c => short[c],
    ),
    ['Мой день', 'Директору', 'Руководителю продаж', 'Сравнение менеджеров', 'Контроль менеджера', 'Журнал действий'],
  );
  assert.deepEqual(
    ['see.contact_details', 'see.files', 'see.notes'].map(c => short[c]),
    ['Контакты: телефоны и почты', 'Файлы', 'Примечания и история'],
  );
  assert.deepEqual(
    ['settings.pipelines', 'settings.users', 'settings.roles', 'settings.integrations', 'settings.maintenance'].map(
      c => short[c],
    ),
    ['Воронки, этапы и поля', 'Сотрудники и отделы', 'Роли', 'Интеграции', 'Обслуживание'],
  );
  assert.deepEqual(
    ['section.base', 'section.inbox', 'section.files', 'api.mcp', 'api.personal'].map(c => short[c]),
    ['База', 'Входящие', 'Файлы', 'Свой агент по MCP', 'Личный ключ API'],
  );
  // таблица «Действия»: короткая подпись — столбец
  assert.deepEqual(
    ['deals.create', 'deals.edit', 'deals.delete', 'deals.export', 'deals.import'].map(c => short[c]),
    ['Создавать', 'Править', 'Удалять', 'Выгружать', 'Загружать'],
  );
  assert.equal(short['notes.create'], 'Создавать');
  assert.equal(short['files.upload'], 'Создавать');
});
