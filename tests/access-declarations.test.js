// Снимок объявлений права у маршрутов. Сторож «403» (access-deny-sweep.test.js) проверяет только пустую роль:
// у неё любой код права даёт 403, поэтому неверный код, понижение до signedIn/open или слишком широкий needAny
// он не заметит. Этот тест сверяет каждое объявление со списком в tests/access-declarations.json:
// смена права у маршрута должна быть видимой, проверенной в ревью правкой этого файла.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-crm-decl-'));
process.env.DATABASE_PATH = join(dir, 'crm.db');
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { snapshotLines } = await import('../scripts/access-snapshot.mjs');

test('объявления права у маршрутов совпадают со снимком', async () => {
  const expected = JSON.parse(readFileSync(new URL('./access-declarations.json', import.meta.url), 'utf8'));
  const actual = await snapshotLines();
  const added = actual.filter(l => !expected.includes(l));
  const removed = expected.filter(l => !actual.includes(l));
  const message = [
    'Объявление права у маршрута изменилось: проверьте и обновите tests/access-declarations.json осознанно',
    '(node scripts/access-snapshot.mjs > tests/access-declarations.json).',
    added.length ? 'Новые или изменённые:\n  + ' + added.join('\n  + ') : '',
    removed.length ? 'Исчезли или были другими:\n  - ' + removed.join('\n  - ') : '',
  ]
    .filter(Boolean)
    .join('\n');
  assert.ok(!added.length && !removed.length, message);
});
