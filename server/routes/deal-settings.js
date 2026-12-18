// Маршруты: вид карточки, сохранённые фильтры, причины отказа, теги, колонки списков
import { parseJson, parseJsonObject } from '../../src/json.js';
import { need, signedIn, personal } from '../access/route-access.js';
import { can, isGuest, pipelineScopeSql, seePipeline, seesAllDeals } from '../access/policy.js';
import {
  int,
  idExists,
  fail,
  db,
  dealCardCustomIds,
  value,
  required,
  validDealFilter,
  lossReasonRows,
  reasonName,
  reasonTaken,
  event,
  dealTagCounts,
  rewriteDealTags,
  tagLeft,
  defaultDealColumns,
  validDealColumn,
  entityColumnDefaults,
  validEntityColumn,
} from '../core.js';
import { defaultDealCardFields, validDealCardFields } from '../../src/deal-card-layout.js';
// список колонок годится, если в нём 1–100 разных ключей, среди них есть «name», и каждый ключ допустим
function validColumnList(columns, isValidKey) {
  if (!Array.isArray(columns) || columns.length < 1 || columns.length > 100) return false;
  if (!columns.includes('name') || new Set(columns).size !== columns.length) return false;
  return columns.every(key => typeof key === 'string' && isValidKey(key));
}
export default function registerDealSettingsRoutes(app) {
  app.get('/api/pipelines/:id/card-layout', signedIn, (req, res) => {
    const id = int(req.params.id);
    // чужая воронка при назначенных воронках — как несуществующая
    if (!seePipeline(req, id)) return fail(res, 404, 'Воронка не найдена');
    const layout = db.prepare('SELECT fields_json,show_avatar FROM deal_card_layouts WHERE pipeline_id=?').get(id);
    const parsed = parseJson(layout?.fields_json, null);
    const useSaved = parsed && validDealCardFields(parsed, dealCardCustomIds());
    return res.json({
      pipeline_id: id,
      fields: useSaved ? parsed : defaultDealCardFields,
      show_avatar: layout ? Boolean(layout.show_avatar) : false,
    });
  });
  app.put('/api/pipelines/:id/card-layout', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      fields = req.body?.fields,
      showAvatar = req.body?.show_avatar ?? true;
    if (!idExists('pipelines', id)) return fail(res, 404, 'Воронка не найдена');
    if (!validDealCardFields(fields, dealCardCustomIds()))
      return fail(res, 400, 'Выберите от одного до семи полей сделки');
    if (typeof showAvatar !== 'boolean') return fail(res, 400, 'Проверьте отображение аватара');
    const avatarFlag = showAvatar ? 1 : 0;
    db.prepare(
      'INSERT INTO deal_card_layouts (pipeline_id,fields_json,show_avatar) VALUES (?,?,?) ON CONFLICT(pipeline_id) DO UPDATE SET fields_json=excluded.fields_json,show_avatar=excluded.show_avatar',
    ).run(id, JSON.stringify(fields), avatarFlag);
    return res.json({ pipeline_id: id, fields, show_avatar: showAvatar });
  });
  app.get('/api/me/deal-filters', signedIn, (req, res) =>
    res.json(
      db
        .prepare(
          'SELECT id,name,filter_json,created_at FROM deal_saved_filters WHERE user_id=? ORDER BY name COLLATE NOCASE,id',
        )
        .all(req.user.id)
        .map(({ filter_json, ...row }) => ({ ...row, filter: JSON.parse(filter_json) })),
    ),
  );
  app.post('/api/me/deal-filters', personal, (req, res) => {
    const name = value(req.body.name, 80),
      filter = req.body.filter;
    if (!required(req.body.name, 80) || !validDealFilter(filter))
      return fail(res, 400, 'Проверьте название и условия фильтра');
    const existing = db
      .prepare('SELECT id,name FROM deal_saved_filters WHERE user_id=?')
      .all(req.user.id)
      .find(row => row.name.toLocaleLowerCase('ru-RU') === name.toLocaleLowerCase('ru-RU'));
    if (
      !existing &&
      db.prepare('SELECT COUNT(*) total FROM deal_saved_filters WHERE user_id=?').get(req.user.id).total >= 30
    )
      return fail(res, 400, 'Можно сохранить не больше 30 фильтров');
    if (existing)
      db.prepare('UPDATE deal_saved_filters SET name=?,filter_json=? WHERE id=?').run(
        name,
        JSON.stringify(filter),
        existing.id,
      );
    else
      db.prepare('INSERT INTO deal_saved_filters (user_id,name,filter_json) VALUES (?,?,?)').run(
        req.user.id,
        name,
        JSON.stringify(filter),
      );
    const filterId = existing?.id || db.prepare('SELECT last_insert_rowid() id').get().id;
    const row = db.prepare('SELECT id,name,filter_json,created_at FROM deal_saved_filters WHERE id=?').get(filterId);
    return res.json({
      id: row.id,
      name: row.name,
      filter: JSON.parse(row.filter_json),
      created_at: row.created_at,
    });
  });
  // today CRM: переименовать сохранённый фильтр (карандаш в списке фильтров)
  app.patch('/api/me/deal-filters/:id', personal, (req, res) => {
    const id = int(req.params.id),
      name = value(req.body.name, 80);
    if (!required(req.body.name, 80)) return fail(res, 400, 'Введите название фильтра');
    const row = db.prepare('SELECT id FROM deal_saved_filters WHERE id=? AND user_id=?').get(id, req.user.id);
    if (!row) return fail(res, 404, 'Фильтр не найден');
    if (
      db
        .prepare('SELECT id,name FROM deal_saved_filters WHERE user_id=? AND id<>?')
        .all(req.user.id, id)
        .some(item => item.name.toLocaleLowerCase('ru-RU') === name.toLocaleLowerCase('ru-RU'))
    )
      return fail(res, 409, 'Фильтр с таким названием уже есть');
    db.prepare('UPDATE deal_saved_filters SET name=? WHERE id=?').run(name, id);
    const saved = db.prepare('SELECT id,name,filter_json,created_at FROM deal_saved_filters WHERE id=?').get(id);
    res.json({ id: saved.id, name: saved.name, filter: JSON.parse(saved.filter_json), created_at: saved.created_at });
  });
  // список для выбора видят все; число сделок у каждой причины — тому, кто их правит (settings.pipelines)
  app.get('/api/loss-reasons', signedIn, (req, res) => res.json(lossReasonRows(can(req, 'settings.pipelines'))));
  app.post('/api/loss-reasons', need('settings.pipelines'), (req, res) => {
    const name = reasonName(req.body.name);
    if (!name) return fail(res, 400, 'Введите причину отказа');
    if (reasonTaken(name)) return fail(res, 409, 'Такая причина уже есть');
    const position = (db.prepare('SELECT MAX(position) top FROM loss_reasons').get().top || 0) + 1;
    const id = db.prepare('INSERT INTO loss_reasons (name,position) VALUES (?,?)').run(name, position).lastInsertRowid;
    res
      .status(201)
      .json({ ...db.prepare('SELECT id,name,position,hidden FROM loss_reasons WHERE id=?').get(id), deals: 0 });
  });
  app.patch('/api/loss-reasons/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      row = db.prepare('SELECT * FROM loss_reasons WHERE id=?').get(id);
    if (!row) return fail(res, 404, 'Причина не найдена');
    let changed = 0;
    const name = req.body.name !== undefined ? reasonName(req.body.name) : null;
    if (req.body.name !== undefined && !name) return fail(res, 400, 'Введите причину отказа');
    if (name && reasonTaken(name, id)) return fail(res, 409, 'Такая причина уже есть');
    db.transaction(() => {
      if (name) {
        db.prepare('UPDATE loss_reasons SET name=? WHERE id=?').run(name, id);
        // переименовать и в сделках, если попросили (по умолчанию — да): дата изменения сделок не трогается
        if (req.body.rename_deals !== false && name !== row.name) {
          const deals = db.prepare('SELECT id FROM deals WHERE loss_reason=? COLLATE NOCASE').all(row.name);
          const update = db.prepare('UPDATE deals SET loss_reason=? WHERE id=?');
          for (const deal of deals) {
            update.run(name, deal.id);
            event(deal.id, req.user.id, `Причина отказа переименована: ${row.name} → ${name}`);
            changed++;
          }
        }
      }
      if (req.body.hidden !== undefined)
        db.prepare('UPDATE loss_reasons SET hidden=? WHERE id=?').run(req.body.hidden ? 1 : 0, id);
    })();
    res.json({ reason: lossReasonRows(true).find(item => item.id === id), changed });
  });
  app.put('/api/loss-reasons/order', need('settings.pipelines'), (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(int) : [];
    const all = db
      .prepare('SELECT id FROM loss_reasons')
      .all()
      .map(row => row.id);
    if (ids.length !== all.length || ids.some(id => !all.includes(id)) || new Set(ids).size !== ids.length)
      return fail(res, 400, 'Неверный порядок причин');
    const update = db.prepare('UPDATE loss_reasons SET position=? WHERE id=?');
    db.transaction(() => ids.forEach((id, index) => update.run(index + 1, id)))();
    res.json(lossReasonRows(true));
  });
  app.delete('/api/loss-reasons/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      row = db.prepare('SELECT * FROM loss_reasons WHERE id=?').get(id);
    if (!row) return fail(res, 404, 'Причина не найдена');
    if (db.prepare('SELECT 1 FROM deals WHERE loss_reason=? COLLATE NOCASE LIMIT 1').get(row.name))
      return fail(res, 409, 'Причина уже стоит в сделках — её можно скрыть');
    db.prepare('DELETE FROM loss_reasons WHERE id=?').run(id);
    res.json({ ok: true });
  });
  // цвета тегов: общий цвет на имя тега, без учёта регистра; хранится в tag_colors
  const tagColorKey = tag =>
    String(tag || '')
      .trim()
      .toLocaleLowerCase('ru-RU');
  const hexColor = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
  const allTagColors = () =>
    Object.fromEntries(
      db
        .prepare('SELECT tag_key,color FROM tag_colors')
        .all()
        .map(r => [r.tag_key, r.color]),
    );
  // цвета видны только у тегов видимых сделок: ключ таблицы цветов — имя тега, а тег чужой сделки — чужие данные
  const tagColorMap = req => {
    const colors = allTagColors();
    if (seesAllDeals(req)) return colors;
    const visible = new Set(dealTagCounts(req).map(item => tagColorKey(item.name)));
    return Object.fromEntries(Object.entries(colors).filter(([key]) => visible.has(key)));
  };
  const withColors = list => {
    const colors = allTagColors();
    return list.map(item => ({ ...item, color: colors[tagColorKey(item.name)] || '' }));
  };
  app.get('/api/deal-tags', signedIn, (req, res) => res.json(withColors(dealTagCounts(req))));
  app.get('/api/tag-colors', signedIn, (req, res) => res.json(tagColorMap(req)));
  app.put('/api/tag-colors', need('deals.edit'), (req, res) => {
    const tag = value(req.body.tag, 100),
      color = req.body.color;
    if (!tag || tag.includes(',')) return fail(res, 400, 'Укажите тег');
    if (color && !hexColor(color)) return fail(res, 400, 'Проверьте цвет');
    if (color)
      db.prepare(
        'INSERT INTO tag_colors (tag_key,color) VALUES (?,?) ON CONFLICT(tag_key) DO UPDATE SET color=excluded.color',
      ).run(tagColorKey(tag), color.toLowerCase());
    else db.prepare('DELETE FROM tag_colors WHERE tag_key=?').run(tagColorKey(tag));
    res.json(tagColorMap(req));
  });
  // цвета, уже заданные этапам и тегам: строка «Ваши цвета» в палитре. Гостю — цвета этапов его воронок
  // и тегов видимых сделок: цвет чужого тега выдаёт, что такой тег есть
  const guestColors = req => {
    const scope = pipelineScopeSql(req, 'p');
    const stageColors = db
      .prepare(
        `SELECT DISTINCT lower(s.color) c FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE ${scope.sql}`,
      )
      .pluck()
      .all(scope.params);
    return [...new Set([...stageColors, ...Object.values(tagColorMap(req))])].sort();
  };
  app.get('/api/colors/used', signedIn, (req, res) =>
    res.json(
      (isGuest(req)
        ? guestColors(req)
        : db
            .prepare('SELECT DISTINCT lower(color) c FROM stages UNION SELECT DISTINCT color FROM tag_colors')
            .pluck()
            .all()
      ).filter(hexColor),
    ),
  );
  app.post('/api/deal-tags/rename', need('settings.pipelines'), (req, res) => {
    const from = value(req.body.from, 100),
      to = value(req.body.to, 100);
    if (!from || !to || to.includes(',')) return fail(res, 400, 'Введите новое название тега без запятых');
    const changed = rewriteDealTags(from, to, req);
    // цвет переезжает с тегом; при слиянии с существующим тегом остаётся цвет того тега. Тег, оставшийся в невидимых
    // сделках, сохраняет свой цвет
    const old = db.prepare('SELECT color FROM tag_colors WHERE tag_key=?').get(tagColorKey(from));
    if (old && tagColorKey(from) !== tagColorKey(to) && !tagLeft(from)) {
      db.prepare('INSERT OR IGNORE INTO tag_colors (tag_key,color) VALUES (?,?)').run(tagColorKey(to), old.color);
      db.prepare('DELETE FROM tag_colors WHERE tag_key=?').run(tagColorKey(from));
    }
    res.json({ changed, tags: withColors(dealTagCounts(req)) });
  });
  app.post('/api/deal-tags/delete', need('settings.pipelines'), (req, res) => {
    const tag = value(req.body.tag, 100);
    if (!tag) return fail(res, 400, 'Укажите тег');
    const changed = rewriteDealTags(tag, '', req);
    if (!tagLeft(tag)) db.prepare('DELETE FROM tag_colors WHERE tag_key=?').run(tagColorKey(tag));
    res.json({ changed, tags: withColors(dealTagCounts(req)) });
  });
  app.delete('/api/me/deal-filters/:id', personal, (req, res) => {
    const result = db
      .prepare('DELETE FROM deal_saved_filters WHERE id=? AND user_id=?')
      .run(int(req.params.id), req.user.id);
    if (!result.changes) return fail(res, 404, 'Фильтр не найден');
    res.json({ ok: true });
  });
  // ширина колонки списка сделок: целые px в разумных пределах, только у известных колонок
  const MIN_COLUMN_WIDTH = 70,
    MAX_COLUMN_WIDTH = 900;
  const cleanWidths = input => {
    const out = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
    for (const [key, width] of Object.entries(input).slice(0, 100)) {
      if (!validDealColumn(key) || !Number.isFinite(width)) continue;
      out[key] = Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width)));
    }
    return out;
  };
  const savedDealColumns = userId => {
    const saved = db.prepare('SELECT columns_json,widths_json FROM deal_list_columns WHERE user_id=?').get(userId);
    let columns = defaultDealColumns,
      widths = {};
    if (saved) {
      const parsed = parseJson(saved.columns_json, null);
      if (Array.isArray(parsed)) columns = parsed.filter(validDealColumn);
      widths = cleanWidths(parseJsonObject(saved.widths_json));
    }
    return { columns: columns.includes('name') ? columns : defaultDealColumns, widths };
  };
  app.get('/api/me/deal-columns', signedIn, (req, res) => res.json(savedDealColumns(req.user.id)));
  app.put('/api/me/deal-columns', personal, (req, res) => {
    const { columns } = req.body;
    if (!validColumnList(columns, validDealColumn)) return fail(res, 400, 'Проверьте колонки списка');
    // ширины — по желанию: не прислали — остаются прежние
    const widths = req.body.widths === undefined ? savedDealColumns(req.user.id).widths : cleanWidths(req.body.widths);
    db.prepare(
      'INSERT INTO deal_list_columns (user_id,columns_json,widths_json) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET columns_json=excluded.columns_json,widths_json=excluded.widths_json',
    ).run(req.user.id, JSON.stringify(columns), JSON.stringify(widths));
    return res.json({ columns, widths });
  });
  app.get('/api/me/entity-columns', signedIn, (req, res) => {
    const kind = value(req.query.kind, 20);
    const defaults = entityColumnDefaults[kind];
    if (!defaults) return fail(res, 400, 'Проверьте тип списка');
    const row = db
      .prepare('SELECT columns_json FROM entity_list_columns WHERE user_id=? AND kind=?')
      .get(req.user.id, kind);
    const parsed = parseJson(row?.columns_json, null);
    const chosen = Array.isArray(parsed)
      ? parsed.filter(key => typeof key === 'string' && validEntityColumn(kind, key))
      : defaults;
    return res.json({ columns: chosen.includes('name') ? chosen : defaults });
  });
  app.put('/api/me/entity-columns', personal, (req, res) => {
    const kind = value(req.body.kind, 20);
    const { columns } = req.body;
    if (!entityColumnDefaults[kind] || !validColumnList(columns, key => validEntityColumn(kind, key))) {
      return fail(res, 400, 'Проверьте колонки списка');
    }
    db.prepare(
      'INSERT INTO entity_list_columns (user_id,kind,columns_json) VALUES (?,?,?) ON CONFLICT(user_id,kind) DO UPDATE SET columns_json=excluded.columns_json',
    ).run(req.user.id, kind, JSON.stringify(columns));
    return res.json({ columns });
  });
}
