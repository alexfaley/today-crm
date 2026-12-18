// Обновление существующих сделок по строкам таблицы на сервере: порт
// tools/import/sheet_update_deals.py. Внутри открытой транзакции (server/import/run.js). Только видимое по допуску:
//  - воронки из find.pipelines ищутся среди видимых (невидимая и несуществующая отвечают одинаково);
//  - сделки строки — только среди видимых (dealSqlFor): номер чужой сделки даёт ту же ошибку, что несуществующий;
//  - перевод этапа и теги — deals.edit (нет права: остановка плана); дописать контакт — contacts.edit (нет права:
//    перевод идёт, контакт не дописывается, в плане сказано); создать контакт к сделке — contacts.create и deals.edit;
//    создать этап — settings.pipelines;
//  - поля «Только из API» и скрытые от роли, а без see.contact_details ещё телефоны и почты — остановка плана.
// Остановки Python (SystemExit) — проблемы плана: общая останавливает расчёт, строчная пропускает строку,
// с любыми проблемами транзакцию откатывает run.js. Сделка на нужном этапе не двигается, тег не дублируется,
// у контакта заполняются только пустые поля. Названия счётчиков — как у Python.
import { createOps } from './ops.js';
import { createLookup } from './lookup.js';
import { NO_DETAILS, RowSkip, createReport, readOnlyField, requireColumns, rowList } from './engine-common.js';
import { SheetError, cell, clean, cut, formatPhone, isEmpty, lower, matchKey } from './sheet.js';
import { dealSqlFor } from '../access/policy.js';

const MAX_NUMBERS = 50;

export function runUpdateDeals({ db, planId: _planId = null, settings, grant, rows, columns, apply = false }) {
  const report = createReport();
  const summary = {
    строк: rows.length,
    'сделок найдено': 0,
    переведено: 0,
    'уже на этапе': 0,
    'закрытые пропущены': 0,
    'тег поставлен': 0,
    'этапы созданы': [],
    'контактов создано': 0,
    'полей контакта дописано': 0,
    'полей уже было': 0,
    'строк без сделок': 0,
    'строки без сделок': [],
  };
  try {
    setup();
  } catch (error) {
    if (!(error instanceof SheetError)) throw error;
    report.problem(error.row, error.message);
  }
  return { summary, ...report.done() };

  function setup() {
    if (!grant?.dealsImport) throw new SheetError('Нет прав на загрузку сделок');
    // план (apply = false) ничего не пишет: записи остаются в слое памяти (server/import/ops.js)
    const ops = createOps(db, grant, { virtual: !apply });
    const lookup = createLookup(db, grant);
    const find = settings.find;
    const contactConf = settings.contact ?? {};
    const findKey = Object.keys(find).find(k => k !== 'pipelines');
    const findColumns = [].concat(find[findKey]);

    requireColumns(
      [
        ...findColumns,
        ...(settings.check_name ? [settings.check_name] : []),
        ...Object.values(contactConf.fill ?? {}),
        ...(contactConf.create_name ? [contactConf.create_name] : []),
      ],
      columns,
    );
    if ((settings.stage || settings.add_tags?.length) && !grant.dealsEdit)
      throw new SheetError('Нет права редактировать сделки: перевод на этап и теги недоступны вашей роли');
    const fill = contactConf.fill ?? {};
    const detailKeys = ['phone', 'work_phone', 'email', 'email2', 'email3'];
    if (
      !grant.contactDetails &&
      (Object.keys(fill).some(k => detailKeys.includes(k)) || ['contact_phone', 'contact_email'].includes(findKey))
    )
      throw new SheetError(NO_DETAILS);
    for (const key of Object.keys(fill))
      if (key.startsWith('field:')) readOnlyField(grant, ops.field('contact', key.slice(6)), 'контакта');
    let findField = null;
    if (findKey.startsWith('contact_field:')) {
      findField = ops.field('contact', findKey.slice('contact_field:'.length));
      readOnlyField(grant, findField, 'контакта');
    }
    const skip = settings.skip_values ?? [];
    const skipClosed = settings.skip_closed ?? true;

    // ── воронки, где искать (только видимые) ──
    const visiblePipes = db
      .prepare('SELECT id,name FROM pipelines ORDER BY sort_order,id')
      .all()
      .filter(p => grant.pipelineIds === null || grant.pipelineIds.includes(p.id));
    const pipelines = find.pipelines.map(name => {
      const p = visiblePipes.find(v => lower(v.name) === lower(clean(name)));
      if (!p)
        throw new SheetError(
          `Воронки «${name}» нет. Есть: ${visiblePipes.map(v => v.name).join(', ') || 'нет доступных воронок'}`,
        );
      return p;
    });
    const pipeIds = [...new Set(pipelines.map(p => p.id))];

    // ── целевой этап в каждой воронке ──
    const target = new Map();
    if (settings.stage) {
      for (const p of new Map(pipelines.map(x => [x.id, x])).values()) {
        const found = db
          .prepare('SELECT id FROM stages WHERE pipeline_id=? AND ru_lower(name)=? ORDER BY id LIMIT 1')
          .pluck()
          .get(p.id, lower(clean(settings.stage)));
        if (found) {
          target.set(p.id, found);
          continue;
        }
        if (!settings.create_stage_after)
          throw new SheetError(
            `В воронке «${p.name}» нет этапа «${settings.stage}»; создать его можно с настройкой create_stage_after`,
          );
        if (!grant.pipelinesAdmin)
          throw new SheetError(
            `В воронке «${p.name}» нет этапа «${settings.stage}», а создавать этапы может только сотрудник с правом настраивать воронки`,
          );
        const anchor = db
          .prepare('SELECT sort_order,color FROM stages WHERE pipeline_id=? AND ru_lower(name)=? ORDER BY id LIMIT 1')
          .get(p.id, lower(clean(settings.create_stage_after)));
        if (!anchor)
          throw new SheetError(
            `В воронке «${p.name}» нет этапа «${settings.create_stage_after}», после которого ставить «${settings.stage}»`,
          );
        // цвет — как у этапа с тем же названием в другой видимой воронке
        const color =
          db
            .prepare(
              `SELECT color FROM stages WHERE ru_lower(name)=? AND pipeline_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`,
            )
            .pluck()
            .get(lower(clean(settings.stage)), JSON.stringify(visiblePipes.map(v => v.id))) ||
          anchor.color ||
          '#cbd9ee';
        const sid = ops.addStageAfter(p.id, clean(settings.stage), anchor.sort_order, color);
        target.set(p.id, sid);
        summary['этапы созданы'].push({ воронка: p.name, этап: clean(settings.stage) });
      }
    }

    // этап «отказ» как цель: нужна причина отказа (lost_reason), как у новых сделок; без неё план остановлен
    const targetLost = new Map();
    for (const [pid, sid] of target) {
      const kind = sid < 0 ? 'active' : db.prepare('SELECT kind FROM stages WHERE id=?').pluck().get(sid);
      if (kind === 'lost') {
        if (!settings.lost_reason)
          throw new SheetError(`Этап «${settings.stage}» — отказ: укажите причину отказа в настройке lost_reason`);
        targetLost.set(pid, settings.lost_reason);
      }
    }

    // ── значения поиска и карты ──
    const valuesOf = row => findColumns.map(c => cell(row, c, columns)).filter(v => !isEmpty(v));
    const all = rows.map(valuesOf);
    const flat = all.flat();
    const byName = findKey === 'deal_name' ? lookup.dealsByName(pipeIds, flat.map(lower)) : null;
    let contactsOf = null;
    if (findKey === 'contact_phone') contactsOf = lookup.contactsByPhone(flat.map(formatPhone));
    else if (findKey === 'contact_email')
      contactsOf = lookup.contactsByEmail(flat.map(v => lower(v.replace(/ /g, ''))));
    else if (findField) contactsOf = lookup.contactsByMatchKey(findField.id, flat.map(matchKey));
    const contactKey = v =>
      findKey === 'contact_phone'
        ? formatPhone(v)
        : findKey === 'contact_email'
          ? lower(v.replace(/ /g, ''))
          : matchKey(v);

    const vis = dealSqlFor(grant.vis, 'd');
    const dealById = db.prepare(
      `SELECT d.id,s.pipeline_id pid FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=@id AND d.deleted_at IS NULL AND s.pipeline_id IN (SELECT value FROM json_each(@pipelines)) AND ${vis.sql}`,
    );
    // сделки контактов всей пачки двумя запросами по индексам (idx_deals_contact_live, idx_deal_contacts_contact) без
    // условия видимости, потом видимость одним запросом по номерам: условие видимости у ролей «свои» и «отдел» на строку
    // стоило ~5 мс, и 10 000 строк шли минуты
    const dealsOfContacts = new Map(); // id контакта → [{ id, pid }] видимых сделок воронок поиска
    if (contactsOf) {
      const contactIds = [...new Set([...contactsOf.values()].flat())];
      if (contactIds.length) {
        const byMain = db.prepare(
          'SELECT d.id,d.contact_id cid,s.pipeline_id pid FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.contact_id IN (SELECT value FROM json_each(@contacts)) AND d.deleted_at IS NULL AND s.pipeline_id IN (SELECT value FROM json_each(@pipelines))',
        );
        const byLink = db.prepare(
          'SELECT d.id,dc.contact_id cid,s.pipeline_id pid FROM deal_contacts dc JOIN deals d ON d.id=dc.deal_id JOIN stages s ON s.id=d.stage_id WHERE dc.contact_id IN (SELECT value FROM json_each(@contacts)) AND d.deleted_at IS NULL AND s.pipeline_id IN (SELECT value FROM json_each(@pipelines))',
        );
        const args = { contacts: JSON.stringify(contactIds), pipelines: JSON.stringify(pipeIds) };
        const found = [...byMain.all(args), ...byLink.all(args)];
        const seen = new Set(
          db
            .prepare(`SELECT d.id FROM json_each(@ids) j CROSS JOIN deals d ON d.id=j.value WHERE ${vis.sql}`)
            .pluck()
            .all({ ...vis.params, ids: JSON.stringify([...new Set(found.map(f => f.id))]) }),
        );
        for (const f of found) {
          if (!seen.has(f.id)) continue;
          if (!dealsOfContacts.has(f.cid)) dealsOfContacts.set(f.cid, new Map());
          dealsOfContacts.get(f.cid).set(f.id, { id: f.id, pid: f.pid });
        }
      }
    }
    const pipesJson = JSON.stringify(pipeIds);
    const pipelineOfDeal = db
      .prepare('SELECT s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=?')
      .pluck();
    const dealInfo = db.prepare(
      'SELECT d.name,d.stage_id,s.kind FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=?',
    );
    const liveContact = db.prepare('SELECT 1 FROM contacts WHERE id=? AND deleted_at IS NULL').pluck();
    const kindOfStage = db.prepare('SELECT kind FROM stages WHERE id=?').pluck();
    // сделка сейчас: этап, контакт, компания, ответственный из слоя (план) или базы (применение); вид этапа
    const dealNow = did => {
      const base = dealInfo.get(did);
      const state = ops.dealState(did);
      const kind =
        state.stage_id === base.stage_id ? base.kind : state.stage_id < 0 ? 'active' : kindOfStage.get(state.stage_id);
      return { ...state, kind };
    };

    // сделки строки: [{ id, pid }] без повторов, по возрастанию номера
    const findDeals = (n, values) => {
      const found = new Map();
      for (const v of values) {
        let list = [];
        if (findKey === 'deal_id') {
          if (!/^\d+$/.test(v)) report.deny(n, `«${v}» в колонке ${findColumns.join(', ')} — не номер сделки`);
          list = dealById.all({ ...vis.params, id: Number(v), pipelines: pipesJson });
          if (!list.length) report.deny(n, `Сделки ${v} нет в указанных воронках, она удалена или недоступна вам`);
        } else if (findKey === 'deal_name') {
          list = (byName.get(lower(v)) ?? []).map(id => ({ id, pid: pipelineOfDeal.get(id) }));
        } else {
          for (const cid of contactsOf.get(contactKey(v)) ?? [])
            list.push(...(dealsOfContacts.get(cid)?.values() ?? []));
        }
        for (const d of list) found.set(d.id, d);
      }
      return [...found.values()].sort((a, b) => a.id - b.id);
    };

    const noFill = [];
    const noCreate = [];
    const noName = [];
    const noRows = [];

    rows.forEach((row, i) => {
      const n = i + 1;
      try {
        const deals = findDeals(n, all[i]);
        if (!deals.length) {
          summary['строк без сделок']++;
          if (noRows.length < MAX_NUMBERS) noRows.push(n);
          return;
        }
        const label = settings.check_name ? cell(row, settings.check_name, columns) : `строка ${n}`;
        let contactId = null;
        const rowDeals = [];
        for (const { id: did, pid } of deals) {
          const d = dealNow(did);
          if (settings.check_name) {
            const words = lower(clean(row[settings.check_name]))
              .replace(/[()]/g, ' ')
              .split(' ')
              .filter(w => w.length > 3);
            if (words.length && !words.some(w => lower(d.name).includes(w)))
              report.deny(n, `Сделка ${did} «${d.name}» не похожа на «${label}» — проверьте сопоставление`);
          }
          summary['сделок найдено']++;
          if (skipClosed && d.kind !== 'active') {
            summary['закрытые пропущены']++;
            continue;
          }
          if (target.has(pid)) {
            if (d.stage_id === target.get(pid)) summary['уже на этапе']++;
            else {
              ops.move(did, target.get(pid), targetLost.get(pid) ?? '');
              summary.переведено++;
            }
          }
          if (settings.add_tags?.length && ops.addTags(did, settings.add_tags)) summary['тег поставлен']++;
          if (settings.contact) {
            // контакт из корзины считается отсутствующим: его не дописываем
            let cid =
              (d.contact_id && (d.contact_id < 0 || liveContact.get(d.contact_id)) ? d.contact_id : null) || contactId;
            if (!cid && contactConf.create_name) {
              if (isEmpty(cell(row, contactConf.create_name, columns), skip)) {
                noName.push(n); // пустое имя или «-»: контакт не создаётся
              } else if (!grant.contactsCreate || !grant.dealsEdit) {
                noCreate.push(n);
              } else {
                const name = cut(cell(row, contactConf.create_name, columns), 255);
                const owner = grant.entityOwners.includes(d.owner_id) ? d.owner_id : grant.userId;
                cid = ops.insertContact(name.slice(0, 255), d.company_id, owner);
                ops.contactLog(cid, 'Контакт создан из таблицы');
                summary['контактов создано']++;
              }
            }
            // привязать к сделке контакт, найденный у другой сделки строки, — правка сделки: нужно deals.edit
            if (cid && d.contact_id !== cid && grant.dealsEdit) ops.setDealContact(did, cid);
            if (cid) {
              if (d.contact_id === cid || grant.dealsEdit) ops.linkContact(did, cid);
              contactId = cid;
            }
          }
          rowDeals.push(did);
        }
        if (contactId && contactConf.fill) {
          if (!grant.contactsEdit) noFill.push(n);
          else {
            const values = Object.fromEntries(
              Object.entries(contactConf.fill).map(([key, col]) => [key, row[col] ?? '']),
            );
            const { filled, kept } = ops.fillContact(contactId, values, { skipValues: skip });
            if (filled.length) ops.contactLog(contactId, 'Дописано из таблицы: ' + filled.join(', '));
            summary['полей контакта дописано'] += filled.length;
            summary['полей уже было'] += kept;
          }
        }
        report.sample('строки', { строка: n, сделки: rowDeals });
      } catch (error) {
        if (error instanceof RowSkip) return;
        // правило поля или тегов не пропустило значение строки: проблема строки, без молчаливой потери
        if (error instanceof SheetError) return void report.problem(n, error.message);
        throw error;
      }
    });
    summary['строки без сделок'] = noRows;
    if (summary['строк без сделок'])
      report.warn(
        `Строки без сделок: ${rowList(noRows)}${summary['строк без сделок'] > noRows.length ? ` (всего ${summary['строк без сделок']})` : ''}`,
      );
    if (noFill.length)
      report.warn(`Контакты не дописаны: у роли нет права редактировать контакты (строки ${rowList(noFill)})`);
    if (noName.length) report.warn(`Контакты не созданы: имя пустое (строки ${rowList(noName)})`);
    if (noCreate.length)
      report.warn(
        `Контакты не созданы: нужны права создавать контакты и редактировать сделки (строки ${rowList(noCreate)})`,
      );
  }
}
