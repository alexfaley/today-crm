// Помощники тестов загрузки: сервер на временной базе, вымышленные поля и воронка «Образец»,
// расчёт плана движком прямо в основном потоке (computePlan) от имени выбранного сотрудника.
import { startServer } from './access-helpers.mjs';

export async function setupImport(prefix = 'import-engine') {
  const ctx = await startServer(prefix);
  const { db } = ctx;
  const { importGrant } = await import('../server/access/policy.js');
  const { parseSettings } = await import('../server/import/settings.js');
  const { registerImportFunctions } = await import('../server/import/db-functions.js');
  const { computePlan } = await import('../server/import/run.js');
  const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  const field = (entity, name, type = 'text', api = 0) =>
    Number(
      db
        .prepare("INSERT INTO custom_fields (entity_type,name,field_type,options_json,api_only) VALUES (?,?,?,'[]',?)")
        .run(entity, name, type, api).lastInsertRowid,
    );
  const pipeline = (name, extra = []) => {
    const pid = Number(
      db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,(SELECT COUNT(*) FROM pipelines))').run(name)
        .lastInsertRowid,
    );
    [...extra, ['Успешно реализовано', 'won'], ['Закрыто и не реализовано', 'lost']].forEach(
      ([n, kind = 'active'], i) =>
        db
          .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)')
          .run(pid, n, '#abcdef', i, kind),
    );
    return pid;
  };
  const columnsOf = rows => [...new Set(rows.flatMap(r => Object.keys(r)))];

  // kind, settings, rows; opts: user (id сотрудника, по умолчанию админ), apply, planId, grant (готовый допуск)
  const run = (kind, rawSettings, rows, { user = adminId, apply = false, planId = 1, grant, via = 'mcp' } = {}) => {
    const parsed = parseSettings(kind, rawSettings);
    if (!parsed.settings) throw new Error('настройки: ' + parsed.errors.join('; '));
    const g = grant ?? importGrant({ user: { id: user }, via });
    registerImportFunctions(db, { actor: user, quiet: kind === 'new_deals' });
    return computePlan({
      db,
      kind,
      planId,
      settings: parsed.settings,
      grant: g,
      rows,
      columns: columnsOf(rows),
      apply,
    });
  };
  const count = table => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  return { ...ctx, adminId, field, pipeline, run, count, importGrant, columnsOf };
}
