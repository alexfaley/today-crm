import { db, fail, int } from '../core.js';
import { need } from '../access/route-access.js';
import { COMMS_BROWSER_ONLY, mayContactClient, seeEntity } from '../access/policy.js';
import { present } from '../access/present.js';
import { publicDemo } from '../env.js';
import { paging, sendPage } from '../paging.js';
import { DEMO_OFF, MAX_TEXT } from './actions.js';
import { channelsOf, visibleChannels } from './links.js';
import { THREAD } from './threads.js';
import { ACCOUNT_SQL, accountFor } from './mailing-queue.js';
import { OPT_OUT_SQL, describeRecipients, selectRecipients } from './mailing-recipients.js';
import { CommsError } from './errors.js';

const manage = need('settings.integrations', 'deals.edit', 'see.notes');
const edit = need('deals.edit', 'see.notes');
const browser = (req, res, next) => (mayContactClient(req) ? next() : fail(res, 403, COMMS_BROWSER_ONLY));
const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const allowed = (obj, keys) =>
  obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
const clean = value => (typeof value === 'string' ? value.trim() : '');

function draft(body) {
  if (!allowed(body, ['integration_id', 'channel', 'name', 'text', 'pause_sec', 'start_time', 'end_time', 'filters']))
    return;
  const { integration_id, channel, pause_sec = 60, start_time = '10:00', end_time = '20:00', filters = {} } = body;
  const name = clean(body.name),
    text = clean(body.text);
  if (
    !name ||
    name.length > 120 ||
    !text ||
    text.length > MAX_TEXT ||
    !positive(integration_id) ||
    !clean(channel) ||
    channel === 'email' ||
    !positive(pause_sec) ||
    pause_sec < 20 ||
    pause_sec > 86400 ||
    !validTime(start_time) ||
    !validTime(end_time) ||
    start_time === end_time
  )
    return;
  if (!allowed(filters, ['pipeline_id', 'stage_id', 'owner_id', 'tag', 'min_days', 'max_days'])) return;
  for (const key of ['pipeline_id', 'stage_id', 'owner_id']) if (key in filters && !positive(filters[key])) return;
  for (const key of ['min_days', 'max_days'])
    if (key in filters && (!Number.isSafeInteger(filters[key]) || filters[key] < 0 || filters[key] > 36500)) return;
  if (filters.min_days > filters.max_days || ('tag' in filters && (!clean(filters.tag) || filters.tag.length > 120)))
    return;
  return { name, text, integration_id, channel, pause_sec, start_time, end_time, filters: JSON.stringify(filters) };
}

function checkAccount(user, row, active = true) {
  const link = accountFor(user, row);
  if (!link?.can_send) throw new CommsError(403, 'Нет прав на отправку с этого аккаунта');
  if (active && (!link.connected || !channelsOf(link).some(c => c.code === row.channel)))
    throw new CommsError(409, 'Аккаунт недоступен');
}
const own = req =>
  db.prepare('SELECT * FROM mailings WHERE creator_id=? AND id=?').get(req.user.id, int(req.params.id));
const preview = (req, row) => {
  const recipients = selectRecipients(req, row, Date.now());
  return { mailing: row, count: recipients.length, items: describeRecipients(req, recipients.slice(0, 20)) };
};

// В транзакции заново читаем состояние. Уникальный частичный индекс страхует от двух запусков
// на одном канале. Пауза не сбрасывает оставшуюся задержку между отправками.
function change(req) {
  const row = own(req);
  if (!row) throw new CommsError(404, 'Рассылка не найдена');
  const { action } = req.params;
  const { state, id, channel, integration_id } = row;
  const starting = action === 'start' || action === 'resume';
  checkAccount(req.user.id, row, starting);
  if (action === 'preview' && state === 'draft') return preview(req, row);
  if ((action === 'start' && state === 'draft') || (action === 'resume' && state === 'paused')) {
    if (
      db
        .prepare("SELECT 1 FROM mailings WHERE integration_id=? AND channel=? AND state='running'")
        .get(integration_id, channel)
    )
      throw new CommsError(409, 'С этого аккаунта уже идёт рассылка');
    if (state === 'draft') {
      const rows = selectRecipients(req, row, Date.now());
      if (!rows.length) throw new CommsError(409, 'Нет получателей');
      const insert = db.prepare(`INSERT INTO mailing_recipients(mailing_id,seq,deal_id,conv_key,contact_id)
        VALUES (@id,@seq,@deal_id,@conv_key,@contact_id)`);
      rows.forEach((item, index) => insert.run({ ...item, id, seq: index + 1 }));
      db.prepare('UPDATE mailings SET total=? WHERE id=?').run(rows.length, id);
    }
    db.prepare(
      "UPDATE mailings SET state='running',reason=NULL,streak=CASE WHEN streak>=5 THEN 0 ELSE streak END WHERE id=?",
    ).run(id);
  } else if (action === 'pause' && state === 'running') {
    db.prepare("UPDATE mailings SET state='paused',reason=NULL WHERE id=?").run(id);
  } else if (action === 'stop' && ['running', 'paused', 'draft'].includes(state)) {
    db.prepare("UPDATE mailings SET state='stopped',reason=NULL WHERE id=?").run(id);
  } else throw new CommsError(409, 'Проверьте состояние рассылки');
  return own(req);
}

const write =
  (handler, status = 200) =>
  (req, res) => {
    if (publicDemo()) return fail(res, 403, DEMO_OFF);
    try {
      return res.status(status).json(db.transaction(handler).immediate(req));
    } catch (error) {
      if (error instanceof CommsError) return fail(res, error.status, error.message);
      throw error;
    }
  };

function preference(req, res) {
  const thread = req.query.thread;
  if (typeof thread !== 'string' || !THREAD.test(thread)) return fail(res, 400, 'Проверьте разговор');
  const row = db.prepare(OPT_OUT_SQL).get({ deal: int(req.params.id), thread });
  if (!row || !seeEntity(req, 'contact', row.id)) return res.json({ available: false });
  let blocked = !!row.blocked;
  if (req.method === 'PUT') {
    if (typeof req.body?.blocked !== 'boolean' || req.body.contact_id !== row.id)
      return fail(res, 409, 'Проверьте контакт');
    blocked = req.body.blocked;
    if (blocked) db.prepare('INSERT OR IGNORE INTO mailing_optouts(contact_id) VALUES (?)').run(row.id);
    else db.prepare('DELETE FROM mailing_optouts WHERE contact_id=?').run(row.id);
  }
  res.json(present(req, 'deal', { available: true, contact_id: row.id, contact_name: row.contact_name, blocked }));
}

export default function registerMailings(app) {
  app.get('/api/deals/:id/mailing-contact', edit, browser, preference);
  app.put('/api/deals/:id/mailing-contact', edit, browser, preference);
  app.get('/api/mailings/accounts', manage, browser, (req, res) => {
    const rows = db.prepare(ACCOUNT_SQL).all({ user: req.user.id });
    res.json(
      rows
        .filter(l => l.connected && l.can_send)
        .flatMap(l =>
          visibleChannels({ ...l, active: true })
            .filter(c => c.code !== 'email')
            .map(c => ({ integration_id: l.id, name: l.name, ...c })),
        ),
    );
  });
  app.get('/api/mailings', manage, browser, (req, res) => {
    const page = paging(req.query, { max: 50 });
    const rows = db
      .prepare(`SELECT * FROM mailings WHERE creator_id=@user ORDER BY id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...page, user: req.user.id });
    sendPage(res, rows, db.prepare('SELECT count(*) FROM mailings WHERE creator_id=?').pluck().get(req.user.id), page);
  });
  app.post(
    '/api/mailings',
    manage,
    browser,
    write(req => {
      const row = draft(req.body);
      if (!row) throw new CommsError(400, 'Проверьте отбор, текст, часы и паузу рассылки');
      checkAccount(req.user.id, row);
      const id = Number(
        db
          .prepare(
            `INSERT INTO mailings(creator_id,integration_id,channel,name,text,filters,pause_sec,start_time,end_time)
      VALUES (@creator,@integration_id,@channel,@name,@text,@filters,@pause_sec,@start_time,@end_time)`,
          )
          .run({ ...row, creator: req.user.id }).lastInsertRowid,
      );
      return preview(req, db.prepare('SELECT * FROM mailings WHERE id=?').get(id));
    }, 201),
  );
  app.put(
    '/api/mailings/:id',
    manage,
    browser,
    write(req => {
      const old = own(req);
      if (!old) throw new CommsError(404, 'Рассылка не найдена');
      if (old.state !== 'draft') throw new CommsError(409, 'Проверьте состояние рассылки');
      const row = draft(req.body);
      if (!row) throw new CommsError(400, 'Проверьте отбор, текст, часы и паузу рассылки');
      checkAccount(req.user.id, row);
      db.prepare(
        `UPDATE mailings SET integration_id=@integration_id,channel=@channel,name=@name,text=@text,filters=@filters,
      pause_sec=@pause_sec,start_time=@start_time,end_time=@end_time WHERE id=@id`,
      ).run({ ...row, id: old.id });
      return preview(req, own(req));
    }),
  );
  app.post('/api/mailings/:id/:action', manage, browser, write(change));
  app.get('/api/mailings/:id/recipients', manage, browser, (req, res) => {
    const row = own(req);
    if (!row) return fail(res, 404, 'Рассылка не найдена');
    const page = paging(req.query, { max: 50 });
    const rows = db
      .prepare(
        `SELECT deal_id,contact_id,status FROM mailing_recipients WHERE mailing_id=@id
      ORDER BY seq LIMIT @limit OFFSET @offset`,
      )
      .all({ ...page, id: row.id });
    sendPage(res, describeRecipients(req, rows), row.total, page);
  });
}
