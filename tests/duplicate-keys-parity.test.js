// Ключи дублей в Python (tools/import/dup_keys.py, загрузчики пишут прямо в базу) совпадают с ключами сервера
// (server/duplicates.js): иначе ключ, записанный загрузчиком, не найдёт ключ, записанный сервером, и дубль пройдёт.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { companyKey, emailKeys, innKey, personKey, phoneKeys, siteKey } from '../server/duplicates.js';
import { isInnField } from '../server/duplicate-guard.js';

const CASES = [
  '',
  '8 (900) 123-45-67, +7 900 765 43 21; 900 111 22 33',
  '+7 (495) 123-45-67 доб. 12',
  '+7 495 1234567 ext.555',
  '84951234567 внутр: 7',
  '9001234567/9007654321\n123',
  '+44 20 7946 0958',
  '12-34',
  '+７ ９００ １２３ ４５ ６７',
  ' Ivan@Example.RU, нет почты; petr@mail.ru  x@y',
  'ООО «Ромашка»',
  '"Ромашка", ооо',
  'ЗАО Ёлка',
  'ООО АО Ромашка ИП',
  'Coca-Cola Co.',
  'ип',
  'Ä',
  'Петров Иван',
  'иван  петров',
  'Иванов-Петров Пётр (менеджер)',
  '𝒜 б',
  'https://www.Romashka.ru/contacts',
  'romashka.ru',
  'WWW.Сайт.РФ/путь?x=1',
  'http://user:pass@shop.example.com:8080/a',
  'example.com:99999',
  'site ru',
  'localhost',
  '192.168.1.10',
  '123456',
  '0x7f.1',
  'ftp://files.example.org',
  'привет',
  '%D1%81%D0%B0%D0%B9%D1%82.%D1%80%D1%84',
  'ИНН 7707083893',
  '7707-083-893',
  '500100732259',
  '123456789',
  'ИНН компании',
  'Инн',
  'КПП',
  'Длинна',
  'Длинный текст',
  'ИНН/КПП',
  'инн2',
  'ИННОВАЦИИ',
];

test('ключи дублей в Python совпадают с сервером', () => {
  const run = spawnSync('python3', ['-I', 'tools/import/dup_keys.py'], {
    input: JSON.stringify(CASES),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const py = JSON.parse(run.stdout);
  CASES.forEach((raw, i) => {
    const js = {
      phone: phoneKeys(raw),
      email: emailKeys(raw),
      site: siteKey(raw),
      person: personKey(raw),
      inn: innKey(raw),
      company: companyKey(raw),
      inn_field: isInnField(raw),
    };
    assert.deepEqual(py[i], js, `пример «${raw}»`);
  });
});
