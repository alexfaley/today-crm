// Чтение базы через mmap (скорость): на 200 000 сделок поиск и карточка быстрее на 25–55%. Страницы mmap —
// файловый кэш системы: при нехватке памяти ядро забирает их само, а кэш страниц SQLite (cache_size) жил бы в памяти
// процесса рядом с потоком отчёта. Размер — SQLITE_MMAP_MB (по умолчанию 256, 0 — выключить).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';

test('база открывается с mmap, размер задаёт SQLITE_MMAP_MB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-mmap-'));
  const saved = process.env.SQLITE_MMAP_MB;
  try {
    delete process.env.SQLITE_MMAP_MB;
    const db = createDb(join(dir, 'a.db'));
    assert.equal(db.pragma('mmap_size', { simple: true }), 256 * 1024 * 1024);
    db.close();
    process.env.SQLITE_MMAP_MB = '0';
    const off = createDb(join(dir, 'b.db'));
    assert.equal(off.pragma('mmap_size', { simple: true }), 0);
    off.close();
  } finally {
    if (saved === undefined) delete process.env.SQLITE_MMAP_MB;
    else process.env.SQLITE_MMAP_MB = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
