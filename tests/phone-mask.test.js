import test from 'node:test';
import assert from 'node:assert/strict';
import {
  caretAfter,
  formatPhone,
  isMobile,
  normalizeEmail,
  placePhone,
  splitExt,
  splitPhones,
  typePhone,
  validEmail,
} from '../src/phone-mask.js';

test('российский номер в любом написании — по маске', () => {
  for (const raw of ['89161234567', '+7 916 123 45 67', '8 (916) 123-45-67', '9161234567', '7-916-123-45-67'])
    assert.equal(formatPhone(raw), '+7 (916) 123-45-67', raw);
  assert.equal(formatPhone('8 495 123 45 67'), '+7 (495) 123-45-67');
});

test('добавочный остаётся у номера', () => {
  assert.equal(formatPhone('8 495 123-45-67 доб. 123'), '+7 (495) 123-45-67 доб. 123');
  assert.equal(formatPhone('+74951234567 ext 5'), '+7 (495) 123-45-67 доб. 5');
  assert.deepEqual(splitExt('+7 (495) 123-45-67 доб. 12'), { main: '+7 (495) 123-45-67', ext: '12' });
});

test('чужая страна и нераспознанное — как ввели', () => {
  assert.equal(formatPhone('+380 44 123 45 67'), '+380 44 123 45 67');
  assert.equal(formatPhone('+1  (212) 555-0100'), '+1 (212) 555-0100');
  assert.equal(formatPhone('123-45-67'), '123-45-67');
  assert.equal(formatPhone('Иван 89161234567'), 'Иван 89161234567');
  assert.equal(formatPhone('+7 916 123 45 67, +7 495 123 45 67'), '+7 916 123 45 67, +7 495 123 45 67');
  assert.equal(formatPhone('  '), '');
});

test('один номер раскладывается по полям, несколько — splitPhones', () => {
  assert.deepEqual(placePhone('89161234567'), { phone: '+7 (916) 123-45-67', work_phone: '' });
  assert.deepEqual(placePhone('84951234567'), { phone: '', work_phone: '+7 (495) 123-45-67' });
  assert.deepEqual(placePhone('+380441234567'), { phone: '+380441234567', work_phone: '' });
  assert.deepEqual(splitPhones('+79161234567, 8 495 123 45 67'), {
    phone: '+7 (916) 123-45-67',
    work_phone: '+7 (495) 123-45-67',
  });
  assert.equal(splitPhones('+79161234567, +79167654321'), null);
  assert.equal(splitPhones('+79161234567, звонить вечером'), null);
  assert.deepEqual(splitPhones('звонить вечером'), { phone: 'звонить вечером', work_phone: '' });
  assert.ok(isMobile('+7 (916) 123-45-67'));
  assert.ok(!isMobile('+7 (495) 123-45-67'));
});

test('маска при наборе', () => {
  assert.equal(typePhone('8'), '+7');
  assert.equal(typePhone('9'), '+7 (9');
  assert.equal(typePhone('+7 (9161'), '+7 (916) 1');
  assert.equal(typePhone('+7 (916) 123456'), '+7 (916) 123-45-6');
  assert.equal(typePhone('+'), '+');
  assert.equal(typePhone(''), '');
  assert.equal(typePhone('+3'), '+3');
  assert.equal(typePhone('+380 44'), '+380 44');
  // лишняя цифра после полного номера не набирается, длинная вставка — как есть
  assert.equal(typePhone('+7 (916) 123-45-678', '+7 (916) 123-45-67'), '+7 (916) 123-45-67');
  assert.equal(typePhone('+7 916 123 45 67, 8 495', '', { paste: true }), '+7 916 123 45 67, 8 495');
  assert.equal(caretAfter('+7 (916) 1', 5), 10);
  assert.equal(caretAfter('+7 (916) 1', 0), 0);
});

test('почта: пробелы и регистр убираем, без @ и точки после @ — ошибка', () => {
  assert.equal(normalizeEmail(' Ivan.Petrov @Mail.RU '), 'ivan.petrov@mail.ru');
  for (const ok of ['', 'a@b.ru', 'ivan.petrov@mail.ru', 'Ivan@Sub.Domain.com']) assert.ok(validEmail(ok), ok);
  for (const bad of ['ivan', 'ivan@mail', 'ivan@mail.', '@mail.ru', 'a@@b.ru', 'a@b@c.ru', 'a@.ru'])
    assert.ok(!validEmail(bad), bad);
});
