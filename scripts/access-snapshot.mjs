// Снимок объявлений права у маршрутов: по строке на маршрут, отсортирован.
// Обновить: node scripts/access-snapshot.mjs > tests/access-declarations.json
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function snapshotLines() {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-snap-'));
  process.env.DATABASE_PATH ||= join(dir, 'crm.db');
  process.env.UPLOAD_DIR ||= join(dir, 'uploads');
  process.env.NODE_ENV ||= 'test';
  const { app } = await import('../server/index.js');
  const { declaredRoutes } = await import('../server/access/route-access.js');
  const lines = declaredRoutes(app).map(({ method, path, access }) => {
    const tail = access.type === 'open' ? access.reason : access.personal ? 'личное' : access.codes.join(' ');
    return `${method} ${path} → ${access.type}${tail ? ' ' + tail : ''}`;
  });
  return [...new Set(lines)].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await snapshotLines(), null, 2));
  process.exit(0);
}
