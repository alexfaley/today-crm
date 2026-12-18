// Маршруты: уведомления администратору, корзина перед удалением навсегда, обслуживание (server/maintenance.js)
import { db, uploadDir, fail } from '../core.js';
import { need, signedIn } from '../access/route-access.js';
import { can } from '../access/policy.js';
import { migrationNotice } from '../migration/runner.js';
import {
  WARN_DAYS,
  diskNotice,
  diskSpace,
  lastMaintenance,
  purgeTrash,
  runMaintenance,
  storageSizes,
  trashExpiring,
} from '../maintenance.js';
import {
  compressPngs,
  compressSettings,
  isCompressing,
  lastCompress,
  nextCompressAt,
  replanCompress,
  saveCompressSettings,
} from '../png-compress.js';

const plural = (n, one, few, many) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;

export default function registerMaintenanceRoutes(app) {
  // уведомления — тем, кто обслуживает CRM (settings.maintenance); их число — красная цифра на пункте «Настройки».
  // Законченный переезд из ОМА — тому, кто его запускал, пока он не отметил отчёт просмотренным (seen_at)
  app.get('/api/notifications', signedIn, (req, res) => {
    const out = [];
    const migration = migrationNotice(db, req.user?.id);
    if (migration) out.push(migration);
    if (!can(req, 'settings.maintenance')) return res.json(out);
    const expiring = trashExpiring(db, WARN_DAYS);
    if (expiring.length) {
      const soonest = Math.min(...expiring.map(item => item.days_left));
      out.push({
        id: 'trash',
        count: expiring.length,
        title: `Из корзины удалятся навсегда ${expiring.length} ${plural(expiring.length, 'запись', 'записи', 'записей')}`,
        text:
          soonest > 0
            ? `Ближайшее удаление — через ${soonest} ${plural(soonest, 'день', 'дня', 'дней')}. Восстановите нужное или удалите сразу.`
            : 'Ближайшее удаление — этой ночью. Восстановите нужное или удалите сразу.',
      });
    }
    const disk = diskNotice(diskSpace(db));
    if (disk) out.push(disk);
    const suspicious = db
      .prepare("SELECT COUNT(*) n FROM inbox_leads WHERE status='pending' AND suspicious<>''")
      .get().n;
    if (suspicious)
      out.push({
        id: 'suspicious',
        count: suspicious,
        title: `${suspicious} ${plural(suspicious, 'заявка', 'заявки', 'заявок')} под подозрением`,
        text: 'Похоже на спам: без отметки формы, слишком быстро или слишком много с одной формы. Проверьте в «Входящих».',
      });
    res.json(out);
  });
  app.get('/api/trash/expiring', need('settings.maintenance'), (_req, res) => res.json(trashExpiring(db, WARN_DAYS)));
  // удалить навсегда сразу, не дожидаясь срока: только записи из корзины, только с подтверждением
  app.post('/api/trash/purge', need('settings.maintenance'), (req, res) => {
    if (req.body?.confirm !== true) return fail(res, 400, 'Подтвердите удаление навсегда');
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 5000) : [];
    res.json({ purged: purgeTrash(db, uploadDir, items) });
  });
  app.get('/api/maintenance', need('settings.maintenance'), (_req, res) => {
    const settings = compressSettings(db);
    res.json({
      last: lastMaintenance(db),
      now: storageSizes(db, uploadDir),
      compress: {
        settings,
        last: lastCompress(db),
        running: isCompressing(),
        next: settings.enabled ? nextCompressAt(settings).toISOString() : null,
      },
    });
  });
  // сжатие PNG в JPEG (server/png-compress.js): расписание и запуск сразу; прогон идёт в фоне, итог — в GET
  app.put('/api/maintenance/compress', need('settings.maintenance'), (req, res) => {
    const error = saveCompressSettings(db, req.body || {});
    if (error) return fail(res, 400, error);
    replanCompress();
    res.json(compressSettings(db));
  });
  app.post('/api/maintenance/compress/run', need('settings.maintenance'), (_req, res) => {
    if (isCompressing()) return fail(res, 409, 'Сжатие уже идёт');
    compressPngs(db, uploadDir).catch(error => console.error('сжатие PNG не прошло:', error));
    res.status(202).json({ started: true });
  });
  app.post('/api/maintenance/run', need('settings.maintenance'), (_req, res) =>
    res.json(runMaintenance(db, uploadDir)),
  );
}
