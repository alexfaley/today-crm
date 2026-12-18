// Маршруты: воронки, этапы, автоматизация, триггеры
import { db, required, fail, int, idExists, value, event } from '../core.js';
import { need, signedIn, personal } from '../access/route-access.js';
import { isGuest, pipelineScopeSql, seePipeline } from '../access/policy.js';
import { listTriggers, normalizeTrigger, applyToCurrent } from '../triggers.js';
import { renumber, applyOrder } from '../pipeline-order.js';
const idParam = req => int(req.params.id);
// этапы новой воронки: [название, цвет, вид]
const NEW_PIPELINE_STAGES = [
  ['Новый лид', '#f5e768', 'active'],
  ['В работе', '#bcd3f6', 'active'],
  ['Успешно реализовано', '#a9ddb1', 'won'],
  ['Закрыто и не реализовано', '#e8b7b7', 'lost'],
];
export default function registerPipelinesRoutes(app) {
  // при «только назначенных воронках» — только назначенные
  app.get('/api/pipelines', signedIn, (req, res) => {
    const scope = pipelineScopeSql(req, 'p');
    res.json(db.prepare(`SELECT p.* FROM pipelines p WHERE ${scope.sql} ORDER BY p.sort_order,p.id`).all(scope.params));
  });
  app.post('/api/pipelines', need('settings.pipelines'), (req, res) => {
    if (!required(req.body.name, 120)) return fail(res, 400, 'Укажите название');
    const title = req.body.name.trim();
    // в конец общего списка: номер даст renumber
    const created = db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,?)').run(title, 1e9);
    const addStage = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
    NEW_PIPELINE_STAGES.forEach(([name, color, kind], order) =>
      addStage.run(created.lastInsertRowid, name, color, order, kind),
    );
    renumber(db);
    res.status(201).json({ id: created.lastInsertRowid, name: title });
  });
  // переименование и архив воронки: {name} и/или {archived: true|false}
  app.patch('/api/pipelines/:id', need('settings.pipelines'), (req, res) => {
    const id = idParam(req);
    if (!idExists('pipelines', id)) return fail(res, 404, 'Воронка не найдена');
    if (req.body.name !== undefined && !required(req.body.name, 120)) return fail(res, 400, 'Укажите название');
    if (req.body.archived !== undefined && typeof req.body.archived !== 'boolean')
      return fail(res, 400, 'Укажите, в архиве ли воронка');
    if (req.body.name !== undefined) db.prepare('UPDATE pipelines SET name=? WHERE id=?').run(req.body.name.trim(), id);
    if (req.body.archived !== undefined) {
      // из архива — в конец своей группы (или общего списка, если группы нет): renumber ставит 1e9 последним
      db.prepare(
        'UPDATE pipelines SET archived_at=CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END, sort_order=CASE WHEN ? THEN sort_order ELSE 1e9 END WHERE id=?',
      ).run(req.body.archived ? 1 : 0, req.body.archived ? 1 : 0, id);
      renumber(db);
    }
    res.json(db.prepare('SELECT * FROM pipelines WHERE id=?').get(id));
  });
  // группы воронок: плашка в меню «Сделки», порядок — PUT /api/pipeline-order
  // гостю — только группы с его воронками: название группы без его воронок — чужие данные
  app.get('/api/pipeline-groups', signedIn, (req, res) => {
    if (!isGuest(req)) return res.json(db.prepare('SELECT * FROM pipeline_groups ORDER BY sort_order,id').all());
    const scope = pipelineScopeSql(req, 'p');
    res.json(
      db
        .prepare(
          `SELECT g.* FROM pipeline_groups g WHERE EXISTS(SELECT 1 FROM pipelines p WHERE p.group_id=g.id AND ${scope.sql}) ORDER BY g.sort_order,g.id`,
        )
        .all(scope.params),
    );
  });
  app.post('/api/pipeline-groups', need('settings.pipelines'), (req, res) => {
    if (!required(req.body.name, 120)) return fail(res, 400, 'Укажите название группы');
    const r = db.prepare('INSERT INTO pipeline_groups (name,sort_order) VALUES (?,?)').run(req.body.name.trim(), 1e9);
    renumber(db);
    res.status(201).json(db.prepare('SELECT * FROM pipeline_groups WHERE id=?').get(r.lastInsertRowid));
  });
  app.patch('/api/pipeline-groups/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id);
    if (!idExists('pipeline_groups', id)) return fail(res, 404, 'Группа не найдена');
    if (!required(req.body.name, 120)) return fail(res, 400, 'Укажите название группы');
    db.prepare('UPDATE pipeline_groups SET name=? WHERE id=?').run(req.body.name.trim(), id);
    res.json(db.prepare('SELECT * FROM pipeline_groups WHERE id=?').get(id));
  });
  // группа удаляется, воронки (и архивные) остаются без группы на её месте
  app.delete('/api/pipeline-groups/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id);
    if (!idExists('pipeline_groups', id)) return fail(res, 404, 'Группа не найдена');
    db.transaction(() => {
      db.prepare('UPDATE pipelines SET group_id=NULL WHERE group_id=?').run(id);
      db.prepare('DELETE FROM pipeline_groups WHERE id=?').run(id);
    })();
    renumber(db);
    res.json({ ok: true });
  });
  // избранные воронки вошедшего: отмечает и переставляет любой сотрудник, только свои
  const favorites = userId =>
    db
      .prepare('SELECT pipeline_id FROM pipeline_favorites WHERE user_id=? ORDER BY sort_order,pipeline_id')
      .all(userId)
      .map(row => row.pipeline_id);
  app.get('/api/pipeline-favorites', signedIn, (req, res) => res.json(favorites(req.user.id)));
  app.put('/api/pipeline-favorites/:id', personal, (req, res) => {
    const id = int(req.params.id);
    // невидимая воронка (назначенные воронки) — как несуществующая
    if (!seePipeline(req, id)) return fail(res, 404, 'Воронка не найдена');
    db.prepare(
      `INSERT OR IGNORE INTO pipeline_favorites (user_id,pipeline_id,sort_order)
       VALUES (?,?,(SELECT COALESCE(MAX(sort_order),-1)+1 FROM pipeline_favorites WHERE user_id=?))`,
    ).run(req.user.id, id, req.user.id);
    res.json(favorites(req.user.id));
  });
  app.delete('/api/pipeline-favorites/:id', personal, (req, res) => {
    db.prepare('DELETE FROM pipeline_favorites WHERE user_id=? AND pipeline_id=?').run(req.user.id, int(req.params.id));
    res.json(favorites(req.user.id));
  });
  // новый порядок своих избранных: ровно те же воронки, иначе 409 (отметили в другой вкладке — меню перечитает)
  app.put('/api/pipeline-favorites', personal, (req, res) => {
    const ids = req.body.ids;
    if (!Array.isArray(ids) || !ids.every(Number.isInteger)) return fail(res, 400, 'Укажите воронки по порядку');
    const actual = favorites(req.user.id);
    if (ids.length !== actual.length || new Set(ids).size !== ids.length || ids.some(id => !actual.includes(id)))
      return fail(res, 409, 'Избранное изменилось: меню обновлено, перетащите ещё раз');
    db.transaction(() => {
      const set = db.prepare('UPDATE pipeline_favorites SET sort_order=? WHERE user_id=? AND pipeline_id=?');
      ids.forEach((id, index) => set.run(index, req.user.id, id));
    })();
    res.json(favorites(req.user.id));
  });
  app.put('/api/pipeline-order', need('settings.pipelines'), (req, res) => {
    const error = applyOrder(db, req.body.items);
    if (error) return fail(res, error.status, error.error);
    res.json({ ok: true });
  });
  // удалить можно только пустую воронку: без сделок (в том числе в корзине), заявок и форм заявок
  app.delete('/api/pipelines/:id', need('settings.pipelines'), (req, res) => {
    const id = idParam(req);
    if (!idExists('pipelines', id)) return fail(res, 404, 'Воронка не найдена');
    const count = sql => db.prepare(sql).get(id).n;
    const deals = count('SELECT COUNT(*) n FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?');
    if (deals)
      return fail(
        res,
        409,
        `В воронке есть сделки (${deals}, вместе с корзиной). Перенесите их или отправьте воронку в архив`,
      );
    if (count('SELECT COUNT(*) n FROM inbox_leads WHERE pipeline_id=?'))
      return fail(res, 409, 'В воронке есть неразобранные заявки. Разберите их или отправьте воронку в архив');
    if (count('SELECT COUNT(*) n FROM lead_forms WHERE pipeline_id=?'))
      return fail(res, 409, 'К воронке привязаны формы заявок. Удалите формы или отправьте воронку в архив');
    if (db.prepare('SELECT COUNT(*) n FROM pipelines').get().n <= 1)
      return fail(res, 409, 'Последнюю воронку удалить нельзя');
    db.prepare('DELETE FROM pipelines WHERE id=?').run(id);
    res.json({ ok: true });
  });
  app.get('/api/stages', signedIn, (req, res) => {
    // all — этапы всех рабочих воронок по порядку меню: фильтр «Все сделки»
    const scope = pipelineScopeSql(req, 'p');
    if (req.query.pipeline_id === 'all')
      return res.json(
        db
          .prepare(
            `SELECT s.* FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE p.archived_at IS NULL AND ${scope.sql} ORDER BY p.sort_order,p.id,s.sort_order,s.id`,
          )
          .all(scope.params),
      );
    // чужая воронка — как несуществующая: пустой список
    const pid = int(req.query.pipeline_id);
    res.json(
      db
        .prepare(
          `SELECT s.* FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE s.pipeline_id=@pid AND ${scope.sql} ORDER BY s.sort_order,s.id`,
        )
        .all({ ...scope.params, pid }),
    );
  });
  app.post('/api/stages', need('settings.pipelines'), (req, res) => {
    const pid = int(req.body.pipeline_id);
    const stageOk = idExists('pipelines', pid) && required(req.body.name, 120);
    if (!stageOk) return fail(res, 400, 'Проверьте этап');
    const activeCount = db.prepare("SELECT COUNT(*) n FROM stages WHERE pipeline_id=? AND kind='active'").get(pid).n;
    // today CRM: position — место среди рабочих этапов (0 — первым); без него этап встаёт последним рабочим
    const position = req.body.position == null ? activeCount : Number(req.body.position);
    if (!Number.isSafeInteger(position) || position < 0 || position > activeCount)
      return fail(res, 400, 'Проверьте место этапа');
    const anchor = db
      .prepare(
        "SELECT sort_order FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1 OFFSET ?",
      )
      .get(pid, position);
    const order = anchor
      ? anchor.sort_order
      : (db.prepare("SELECT MAX(sort_order) m FROM stages WHERE pipeline_id=? AND kind='active'").get(pid).m ?? -1) + 1;
    const r = db.transaction(() => {
      db.prepare('UPDATE stages SET sort_order=sort_order+1 WHERE pipeline_id=? AND sort_order>=?').run(pid, order);
      return db
        .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order) VALUES (?,?,?,?)')
        .run(pid, req.body.name.trim(), value(req.body.color, 20) || '#cbd9ee', order);
    })();
    res.status(201).json({ id: r.lastInsertRowid });
  });
  // today CRM: удалить рабочий этап. Сделки этапа (и из корзины) переносятся в move_to той же воронки — смена попадает в историю.
  app.delete('/api/stages/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      stage = db.prepare('SELECT * FROM stages WHERE id=?').get(id);
    if (!stage) return fail(res, 404, 'Этап не найден');
    if (stage.kind !== 'active') return fail(res, 400, 'Этапы «Успешно» и «Не реализовано» удалить нельзя');
    if (db.prepare("SELECT COUNT(*) n FROM stages WHERE pipeline_id=? AND kind='active'").get(stage.pipeline_id).n <= 1)
      return fail(res, 400, 'В воронке должен остаться хотя бы один рабочий этап');
    const count = db.prepare('SELECT COUNT(*) n FROM deals WHERE stage_id=?').get(id).n;
    const target = int(req.body?.move_to ?? req.query.move_to);
    if (
      count &&
      (!target ||
        target === id ||
        db.prepare('SELECT pipeline_id FROM stages WHERE id=?').get(target)?.pipeline_id !== stage.pipeline_id)
    )
      return fail(res, 409, `На этапе ${count} сделок: выберите, куда их перенести`);
    db.transaction(() => {
      if (count) {
        const moved = db.prepare('SELECT id FROM deals WHERE stage_id=?').all(id);
        db.prepare('UPDATE deals SET stage_id=?,updated_at=CURRENT_TIMESTAMP WHERE stage_id=?').run(target, id);
        const name = db.prepare('SELECT name FROM stages WHERE id=?').get(target).name;
        for (const deal of moved) event(deal.id, req.user.id, `Этап изменён: ${name} · этап «${stage.name}» удалён`);
      }
      db.prepare('DELETE FROM stage_automations WHERE stage_id=?').run(id);
      db.prepare('DELETE FROM stages WHERE id=?').run(id);
    })();
    res.json({ ok: true, moved: count });
  });
  app.patch('/api/stages/:id', need('settings.pipelines'), (req, res) => {
    const id = idParam(req);
    if (!idExists('stages', id) || !required(req.body.name, 120)) return fail(res, 400, 'Проверьте этап');
    db.prepare('UPDATE stages SET name=?,color=? WHERE id=?').run(
      req.body.name.trim(),
      value(req.body.color, 20) || '#cbd9ee',
      id,
    );
    res.json({ ok: true });
  });
  app.put('/api/pipelines/:id/stage-order', need('settings.pipelines'), (req, res) => {
    const pid = int(req.params.id);
    if (!idExists('pipelines', pid)) return fail(res, 404, 'Воронка не найдена');
    const actual = db
        .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id")
        .all(pid)
        .map(x => x.id),
      ids = req.body.ids;
    if (
      !Array.isArray(ids) ||
      ids.length !== actual.length ||
      new Set(ids).size !== actual.length ||
      ids.some(id => !actual.includes(id))
    )
      return fail(res, 400, 'Укажите все рабочие этапы без повторов');
    db.transaction(() => {
      const stmt = db.prepare('UPDATE stages SET sort_order=? WHERE id=?');
      ids.forEach((id, index) => stmt.run(index, id));
    })();
    res.json({ ok: true, ids });
  });
  // старые маршруты (одно правило на этап) — совместимость: первый триггер «задача при переходе»
  app.get('/api/pipelines/:id/automations', signedIn, (req, res) => {
    const pid = int(req.params.id);
    if (!seePipeline(req, pid)) return fail(res, 404, 'Воронка не найдена');
    res.json(
      listTriggers(db, pid)
        .filter(t => t.event === 'enter' && t.action === 'task')
        .map(t => ({ id: t.id, stage_id: t.stage_id, task_title: t.config.title, due_days: t.config.due_days })),
    );
  });
  app.put('/api/stages/:id/automation', need('settings.pipelines'), (req, res) => {
    const id = idParam(req);
    if (!idExists('stages', id)) return fail(res, 404, 'Этап не найден');
    const title = value(req.body.task_title, 255),
      days = Number(req.body.due_days);
    if (!title || !Number.isSafeInteger(days) || days < 0 || days > 365)
      return fail(res, 400, 'Проверьте правило задачи');
    const first = db
      .prepare(
        "SELECT id,config_json FROM stage_triggers WHERE stage_id=? AND event='enter' AND action='task' ORDER BY position,id",
      )
      .get(id);
    const config = {
      ...(first
        ? JSON.parse(first.config_json)
        : { task_type: 'Связаться', due_mode: 'days', due_time: '', assignee: 'deal_owner', important: false }),
      title,
      due_days: days,
    };
    if (first) db.prepare('UPDATE stage_triggers SET config_json=? WHERE id=?').run(JSON.stringify(config), first.id);
    else
      db.prepare("INSERT INTO stage_triggers (stage_id,event,action,config_json) VALUES (?,'enter','task',?)").run(
        id,
        JSON.stringify(config),
      );
    res.json({ stage_id: id, task_title: title, due_days: days });
  });
  app.delete('/api/stages/:id/automation', need('settings.pipelines'), (req, res) => {
    const id = idParam(req);
    if (!idExists('stages', id)) return fail(res, 404, 'Этап не найден');
    db.prepare('DELETE FROM stage_triggers WHERE stage_id=?').run(id);
    res.json({ ok: true });
  });
  // today CRM: несколько триггеров на этап
  app.get('/api/pipelines/:id/triggers', signedIn, (req, res) => {
    const pid = int(req.params.id);
    if (!seePipeline(req, pid)) return fail(res, 404, 'Воронка не найдена');
    res.json(listTriggers(db, pid));
  });
  app.post('/api/stages/:id/triggers', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      stage = db.prepare('SELECT id,kind FROM stages WHERE id=?').get(id);
    if (!stage) return fail(res, 404, 'Этап не найден');
    const t = normalizeTrigger(db, id, req.body || {});
    if (t.error) return fail(res, 400, t.error);
    const pos = db.prepare('SELECT COALESCE(MAX(position),-1)+1 p FROM stage_triggers WHERE stage_id=?').get(id).p;
    const r = db
      .prepare('INSERT INTO stage_triggers (stage_id,event,idle_days,action,config_json,position) VALUES (?,?,?,?,?,?)')
      .run(id, t.event, t.idle_days, t.action, JSON.stringify(t.config), pos);
    res.status(201).json({
      id: r.lastInsertRowid,
      stage_id: id,
      event: t.event,
      idle_days: t.idle_days,
      action: t.action,
      config: t.config,
      position: pos,
    });
  });
  app.patch('/api/triggers/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      old = db.prepare('SELECT * FROM stage_triggers WHERE id=?').get(id);
    if (!old) return fail(res, 404, 'Триггер не найден');
    const t = normalizeTrigger(db, old.stage_id, req.body || {});
    if (t.error) return fail(res, 400, t.error);
    db.prepare('UPDATE stage_triggers SET event=?,idle_days=?,action=?,config_json=? WHERE id=?').run(
      t.event,
      t.idle_days,
      t.action,
      JSON.stringify(t.config),
      id,
    );
    res.json({
      id,
      stage_id: old.stage_id,
      event: t.event,
      idle_days: t.idle_days,
      action: t.action,
      config: t.config,
      position: old.position,
    });
  });
  app.delete('/api/triggers/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id);
    if (!db.prepare('DELETE FROM stage_triggers WHERE id=?').run(id).changes)
      return fail(res, 404, 'Триггер не найден');
    res.json({ ok: true });
  });
  app.post('/api/triggers/:id/apply', need('settings.pipelines'), (req, res) => {
    const result = applyToCurrent(db, int(req.params.id), req.user.id, { event });
    if (!result) return fail(res, 404, 'Триггер не найден');
    res.json(result);
  });
}
