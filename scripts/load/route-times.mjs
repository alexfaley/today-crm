// today CRM: время каждого GET-маршрута на большой базе — замер раньше правки. Обход тот же, что у
// сторожа планов (scripts/load/route-tour.mjs), у администратора и менеджера «только свои»; каждый адрес — 3 раза,
// в таблице лучший и худший. Боевая медленнее машины разработчика примерно в 13 раз (LOAD-TEST.md, cpu-bench).
//   node scripts/load/route-times.mjs <база.db> [мс-порог=20]
// База меняется (вход пишет сессии) — берите копию или тестовую базу (tmp/load/crm.db).
import { login, tourIds, tourPaths } from './route-tour.mjs';

const [file, limit = '20'] = process.argv.slice(2);
if (!file) throw new Error('укажите базу: node scripts/load/route-times.mjs tmp/load/crm.db');
process.env.DATABASE_PATH = file;
process.env.UPLOAD_DIR ||= '/tmp/today-route-times-uploads';
process.env.NODE_ENV = 'test';
const { app, db } = await import('../../server/index.js');
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const rows = [];
for (const email of ['load01@load.test', 'load10@load.test']) {
  const { cookie, user } = await login(base, email);
  const { paths } = tourPaths(tourIds(db, user.id));
  for (const path of paths) {
    const times = [];
    let status = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const r = await fetch(base + path, { headers: { Cookie: cookie } });
      await r.arrayBuffer();
      status = r.status;
      times.push(performance.now() - t0);
    }
    rows.push({ who: email.slice(0, 6), path, status, best: Math.min(...times), worst: Math.max(...times) });
  }
}
server.close();
const slow = rows.filter(r => r.best >= Number(limit)).sort((a, b) => b.best - a.best);
console.log(`| Кто | Адрес | Ответ | Лучшее, мс | Худшее, мс |\n|---|---|---|---|---|`);
for (const r of slow)
  console.log(`| ${r.who} | ${r.path} | ${r.status} | ${Math.round(r.best)} | ${Math.round(r.worst)} |`);
console.log(`\nВсего адресов: ${rows.length}, не быстрее ${limit} мс: ${slow.length}`);
process.exit(0);
