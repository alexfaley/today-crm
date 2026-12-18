// today CRM: замеры для нагрузочного теста. Включаются только при LOAD_METRICS=1
// на тестовом сервере; в боевой сборке маршрутов нет.
// Пишет время обработки каждого запроса по шаблону маршрута («GET /api/deals/:id»), задержку цикла событий Node,
// память и процессор. GET /api/_load/metrics — снимок (только администратор), POST /api/_load/reset — обнулить.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { need } from './access/route-access.js';

const WINDOW = 100000; // значений на маршрут, дальше — по кругу

export const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};

// memory — разбивка памяти процесса для разбора «сколько держит в покое»
export function registerLoadMetrics(
  app,
  { enabled = false, guard = [need('settings.maintenance')], stats = () => null, memory = null, shrink = null } = {},
) {
  if (!enabled) return;
  let routes = new Map();
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  let cpuFrom = process.cpuUsage();

  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') || req.path.startsWith('/api/_load/')) return next();
    const t0 = process.hrtime.bigint();
    res.once('finish', () => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const template = req.route?.path ? req.baseUrl + req.route.path : req.path.replace(/\/\d+(?=\/|$)/g, '/:id');
      const key = `${req.method} ${template}`;
      let r = routes.get(key);
      if (!r) routes.set(key, (r = { values: [], next: 0, n: 0, max: 0 }));
      if (r.values.length < WINDOW) r.values.push(ms);
      else r.values[r.next++ % WINDOW] = ms;
      r.n++;
      if (ms > r.max) r.max = ms;
    });
    next();
  });

  const round = v => (v == null ? null : Math.round(v * 10) / 10);
  app.get('/api/_load/metrics', ...guard, async (req, res) => {
    const cpu = process.cpuUsage(cpuFrom);
    const mem = process.memoryUsage();
    res.json({
      memory: memory ? await memory() : null,
      routes: Object.fromEntries(
        [...routes].map(([key, r]) => [
          key,
          {
            n: r.n,
            p50: round(percentile(r.values, 50)),
            p95: round(percentile(r.values, 95)),
            p99: round(percentile(r.values, 99)),
            max: round(r.max),
          },
        ]),
      ),
      lag: {
        p50: round(lag.percentile(50) / 1e6),
        p99: round(lag.percentile(99) / 1e6),
        max: round(lag.max / 1e6),
      },
      rss_mb: round(mem.rss / 1048576),
      heap_mb: round(mem.heapUsed / 1048576),
      cpu_user_ms: round(cpu.user / 1000),
      cpu_system_ms: round(cpu.system / 1000),
      heavy: stats(),
    });
  });
  // отдать память кэшей SQLite (основное подключение и поток поиска) — чтобы измерить, сколько они держат
  app.post('/api/_load/shrink', ...guard, async (req, res) => {
    await shrink?.();
    res.json({ ok: true });
  });
  app.post('/api/_load/reset', ...guard, (req, res) => {
    routes = new Map();
    lag.reset();
    cpuFrom = process.cpuUsage();
    res.json({ ok: true });
  });
}
