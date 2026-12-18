import test from 'node:test';
import assert from 'node:assert/strict';
import { Phones, contactPhones, formatPhone, inText } from '../server/migration/phones.js';

// случаи из tools/import/test_phones.py

test('formatPhone: маска, добавочный, чужая страна, текст', () => {
  assert.equal(formatPhone('89161234567'), '+7 (916) 123-45-67');
  assert.equal(formatPhone('8 495 123-45-67 доб. 12'), '+7 (495) 123-45-67 доб. 12');
  assert.equal(formatPhone('+380 44 123 45 67'), '+380 44 123 45 67');
  assert.equal(formatPhone('Иван 89161234567'), 'Иван 89161234567');
});

test('inText: номер по маске, ИНН и суммы не берём', () => {
  assert.deepEqual(inText('Иван, звонить на 8 (916) 123-45-67 после 18, ИНН 7701234567'), ['+7 (916) 123-45-67']);
  assert.deepEqual(inText('сумма 1234567890'), []);
});

test('contactPhones: поле PHONE, свои поля, имя контакта', () => {
  const item = {
    name: 'Ольга +7 903 111 22 33',
    custom_fields_values: [
      {
        field_code: 'PHONE',
        values: [
          { value: '8 495 765 43 21', enum_code: 'MOB' },
          { value: '+7 916 123 45 67, +7 916 000 00 00', enum_code: 'WORK' },
        ],
      },
      { field_id: 5, field_code: null, values: [{ value: 'моб. 8-926-555-44-33' }] },
      { field_id: 6, field_code: null, values: [{ value: '8 999 000 00 00' }] },
    ],
  };
  const p = contactPhones(
    item,
    new Map([
      [5, 'Телефон сотовый'],
      [6, 'Бюджет'],
    ]),
  );
  assert.equal(p.phone, '+7 (916) 123-45-67');
  assert.equal(p.work, '+7 (495) 765-43-21');
  assert.deepEqual(p.extra, ['+7 (916) 000-00-00']);
});

test('addText: номер из примечания только в пустое поле', () => {
  const q = new Phones('+7 (916) 123-45-67', '');
  q.addText('рабочий 8 495 111 22 33, мобильный 8 916 999 88 77');
  assert.deepEqual([q.phone, q.work, q.extra], ['+7 (916) 123-45-67', '+7 (495) 111-22-33', []]);
});
