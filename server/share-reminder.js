// today CRM: напоминание «Расскажите о today CRM». Всем сотрудникам, один раз: через 2 недели
// после установки (дата первого сотрудника) — красная цифра у «Поддержать проект», гаснет после просмотра раздела.
const DAY = 86_400_000;
const fromDb = value =>
  value ? new Date(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`) : null;

export function shareDue(installed, seen, now = new Date()) {
  const start = fromDb(installed);
  if (!start || Number.isNaN(start.getTime())) return false;
  if (now.getTime() < start.getTime() + 14 * DAY) return false;
  return !seen;
}

export function shareReminder(db, user, now = new Date()) {
  const installed = db.prepare('SELECT MIN(created_at) at FROM users').get().at;
  const seen = db.prepare('SELECT share_seen_at FROM users WHERE id=?').get(user.id)?.share_seen_at;
  return { due: shareDue(installed, seen, now) };
}

export function markShareSeen(db, user, now = new Date()) {
  db.prepare('UPDATE users SET share_seen_at=? WHERE id=?').run(now.toISOString(), user.id);
}
