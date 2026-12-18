// Маршруты «Обновлений» (server/updates.js, docs/UPDATES.md): только администратору
import { db, fail } from '../core.js';
import { need, signedIn } from '../access/route-access.js';
import { can } from '../access/policy.js';
import {
  UpdateError,
  checkUpdates,
  currentVersion,
  isNewer,
  markUpdateSeen,
  requestUpdate,
  updateBadge,
  updaterState,
} from '../updates.js';

async function view(force) {
  const current = currentVersion();
  const check = await checkUpdates({ force });
  return {
    current,
    ...check,
    available: !!check.latest && isNewer(check.latest.version, current.version),
    updater: updaterState(),
  };
}

export default function registerUpdatesRoutes(app) {
  app.get('/api/updates', need('settings.maintenance'), async (_req, res) => res.json(await view(false)));
  app.post('/api/updates/check', need('settings.maintenance'), async (_req, res) => res.json(await view(true)));
  // цифра — тем, кому открыт раздел «Обновления»
  app.get('/api/updates/badge', signedIn, (req, res) =>
    res.json(can(req, 'settings.maintenance') ? updateBadge(db, req.user) : { due: false }),
  );
  app.post('/api/updates/seen', need('settings.maintenance'), (req, res) => {
    markUpdateSeen(db, req.user);
    res.json({ due: false });
  });
  app.post('/api/updates/install', need('settings.maintenance'), (req, res) => {
    try {
      const request = requestUpdate(req.body?.version, req.user);
      console.log(
        `[updates] заявка на обновление ${request.from_version} → ${request.version} (${request.requested_by})`,
      );
      res.status(202).json({ ok: true, request, updater: updaterState() });
    } catch (error) {
      if (!(error instanceof UpdateError)) throw error;
      fail(res, error.status, error.message);
    }
  });
}

// раз в 6 часов узнаём о новой версии, чтобы администратор увидел уведомление, не заходя в раздел
export function startUpdateChecks() {
  const run = () => checkUpdates().catch(() => {});
  setTimeout(run, 30_000).unref();
  setInterval(run, 6 * 60 * 60 * 1000).unref();
}
