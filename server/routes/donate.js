// Напоминания «Поддержать проект» (server/donate-reminder.js) и «Расскажите о today CRM» (server/share-reminder.js)
import { db } from '../core.js';
import { signedIn } from '../access/route-access.js';
import { isOwner } from '../access/policy.js';
import { donateReminder, markDonateSeen } from '../donate-reminder.js';
import { markShareSeen, shareReminder } from '../share-reminder.js';

export default function registerDonateRoutes(app) {
  // напоминание «Поддержать проект» — только администратору
  app.get('/api/me/donate-reminder', signedIn, (req, res) =>
    res.json(isOwner(req) ? donateReminder(db, req.user) : { due: false }),
  );
  app.post('/api/me/donate-reminder/seen', signedIn, (req, res) => {
    markDonateSeen(db, req.user);
    res.json({ due: false });
  });
  // всем сотрудникам, один раз через 2 недели после установки
  app.get('/api/me/share-reminder', signedIn, (req, res) => res.json(shareReminder(db, req.user)));
  app.post('/api/me/share-reminder/seen', signedIn, (req, res) => {
    markShareSeen(db, req.user);
    res.json({ due: false });
  });
}
