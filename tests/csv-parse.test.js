// Разбор и экранирование CSV: крайние случаи. Ответ зафиксирован до переписывания server/csv.js,
// любая правка разбора должна давать те же строки.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, quoteCsvCell } from '../server/csv.js';

test('разделитель берётся по первой строке', () => {
  assert.deepEqual(parseCsv('a;b;c,d\n1;2,3'), [
    ['a', 'b', 'c,d'],
    ['1', '2,3'],
  ]);
  assert.deepEqual(parseCsv('a,b,c;d\n1,2;3'), [
    ['a', 'b', 'c;d'],
    ['1', '2;3'],
  ]);
  // поровну — запятая
  assert.deepEqual(parseCsv('a;b,c'), [['a;b', 'c']]);
  // разделитель в кавычках первой строки тоже считается
  assert.deepEqual(parseCsv('"a;b;c",d'), [['a;b;c,d']]);
});

test('кавычки: разделитель, перевод строки и двойная кавычка внутри поля', () => {
  assert.deepEqual(parseCsv('"a,b","c""d","e\nf","g\r\nh"'), [['a,b', 'c"d', 'e\nf', 'g\r\nh']]);
  assert.deepEqual(parseCsv('x"y"z,w'), [['xyz', 'w']]);
  assert.deepEqual(parseCsv('"",a'), [['', 'a']]);
  assert.deepEqual(parseCsv('""""'), [['"']]);
  assert.throws(() => parseCsv('"a,b'), /Незакрытая кавычка/);
  assert.throws(() => parseCsv('a\n"b'), /Незакрытая кавычка/);
});

test('переводы строк: LF, CRLF, одиночный CR, хвост файла', () => {
  const rows = [
    ['a', 'b'],
    ['1', '2'],
  ];
  assert.deepEqual(parseCsv('a,b\n1,2'), rows);
  assert.deepEqual(parseCsv('a,b\r\n1,2\r\n'), rows);
  assert.deepEqual(parseCsv('a,b\r1,2\r'), rows);
  assert.deepEqual(parseCsv('a,b\n\n\r\n1,2\n\n'), rows);
});

test('BOM, пустые поля, хвостовая запятая, пустые строки', () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\n1,'), [
    ['a', 'b'],
    ['1', ''],
  ]);
  assert.deepEqual(parseCsv(',,x,\n , \n,,'), [['', '', 'x', '']]);
  assert.deepEqual(parseCsv('a,\n'), [['a', '']]);
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv(null), []);
  assert.deepEqual(parseCsv(undefined), []);
  assert.deepEqual(parseCsv('\uFEFF'), []);
  // BOM снимается только в начале
  assert.deepEqual(parseCsv('a\n\uFEFFb'), [['a'], ['\uFEFFb']]);
  // пробелы сохраняются как есть
  assert.deepEqual(parseCsv(' a , b '), [[' a ', ' b ']]);
});

test('не-строка приводится к тексту', () => {
  assert.deepEqual(parseCsv(12), [['12']]);
});

test('ячейка: кавычки и защита от формул', () => {
  const cases = [
    ['', '""'],
    [null, '""'],
    [undefined, '""'],
    [0, '"0"'],
    ['обычный', '"обычный"'],
    ['с "кавычкой"', '"с ""кавычкой"""'],
    ['=SUM(A1)', `"'=SUM(A1)"`],
    ['+7 999', `"'+7 999"`],
    ['-1', `"'-1"`],
    ['@cmd', `"'@cmd"`],
    ['  =1', `"'=1"`],
    ['\uFEFF=1', `"'=1"`],
    ['\t-x', `"'-x"`],
    ['a=1', '"a=1"'],
    ['="x"', `"'=""x"""`],
    ['перенос\nстроки', '"перенос\nстроки"'],
  ];
  for (const [input, quoted] of cases) assert.equal(quoteCsvCell(input), quoted, String(input));
});

test('выгрузка и разбор сходятся', () => {
  const rows = [
    ['имя', 'телефон', 'заметка'],
    ['Анна "А"', '8 999', 'строка 1\nстрока 2'],
    ['', 'x,y', 'a;b'],
  ];
  const text = rows.map(row => row.map(quoteCsvCell).join(',')).join('\r\n');
  assert.deepEqual(parseCsv(text), rows);
});
