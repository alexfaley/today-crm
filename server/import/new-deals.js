// Новые сделки из строк таблицы на сервере: порт tools/import/sheet_new_deals.py.
// Выполняется внутри открытой транзакции (её открывает и завершает server/import/run.js): воронка и этапы, поля со
// списками, компании, контакты, сделки, поля, примечание, лента, теги, цена, причина отказа. Названия счётчиков сводки
// те же, что у Python. Права и видимость — только по допуску (grant, importGrant):
//  - воронка и всё найденное ищутся среди видимого; невидимая воронка и несуществующая отвечают одинаково;
//  - создать воронку — settings.pipelines и все воронки видимы; контакт и компанию — contacts.import;
//    дописать существующий контакт — contacts.edit (иначе контакт привязывается, поля не дописываются, в плане сказано);
//  - ответственный — из допустимых допуском, у контакта и компании — entityOwners, иначе сам сотрудник;
//  - поля «Только из API» и скрытые от роли, а без see.contact_details ещё телефоны и почты — ошибка плана;
//  - автоматизация воронок не запускается, как у браузерной загрузки CSV.
// Повтор: без external_id сделка с тем же названием в воронке пропускается (как у Python). С external_id повтор — сделка
// с тем же внешним номером в карте переезда (любая воронка, lookup.dealsByExternalId), название не сравнивается:
// две сделки с одним названием и разными номерами создаются обе: на выгрузке ОМА так терялись настоящие сделки.
// Строка без номера сверяется по названию, как раньше, и попадает в предупреждение.
// Остановки Python (SystemExit) здесь — проблемы плана: общая (row: null) останавливает расчёт, строчная пропускает строку.
import { createOps } from './ops.js';
import { createLookup } from './lookup.js';
import { RowSkip, NO_DETAILS, createReport, readOnlyField, requireColumns, rowList } from './engine-common.js';
import { SheetError, cell, clean, cut, formatPhone, isEmpty, lower, matchKey, placePhone, render } from './sheet.js';
import { findDuplicate } from '../duplicate-guard.js';

const TEMPLATE_COLUMNS = template => [...template.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);

export function runNewDeals({ db, planId = null, settings, grant, rows, columns, apply = false }) {
  const report = createReport();
  const summary = {
    строк: rows.length,
    'воронка создана': false,
    'компаний новых': 0,
    'компаний найдено': 0,
    'контактов новых': 0,
    'контактов найдено': 0,
    сделок: 0,
    'пропущено (уже есть)': 0,
    'по этапам': {},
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
    const skip = settings.skip_values ?? [];
    const val = (row, col) => (!col || isEmpty(cell(row, col, columns), skip) ? '' : cell(row, col, columns));
    const company = settings.company ?? {};
    const { match_field: matchName, ...contactCols } = settings.contact ?? {};

    // колонки настроек должны быть в таблице
    requireColumns(
      [
        ...TEMPLATE_COLUMNS(settings.deal_name),
        ...(settings.stage?.column ? [settings.stage.column] : []),
        ...(settings.price ? [settings.price] : []),
        ...(settings.external_id ? [settings.external_id] : []),
        ...(settings.note ?? []),
        ...Object.entries(company)
          .filter(([k]) => k !== 'inn_field')
          .map(([, v]) => v),
        ...Object.values(contactCols),
        ...Object.values(settings.deal_fields ?? {}),
      ],
      columns,
    );
    // контактные данные: роль без see.contact_details их не видит, значит не трогает и не ищет по ним
    if (!grant.contactDetails && (company.phone || company.email || contactCols.phone || contactCols.email))
      throw new SheetError(NO_DETAILS);

    // ответственный
    let owner = grant.userId;
    if (settings.owner) {
      const wanted = lower(clean(settings.owner));
      const found = grant.assignableOwners.find(u => u.email === wanted);
      if (!found)
        throw new SheetError(
          'Этого сотрудника нельзя назначить ответственным: можно только сотрудников в пределах вашего доступа',
        );
      owner = found.id;
    }
    const entityOwner = grant.entityOwners.includes(owner) ? owner : grant.userId;

    // ── воронка и этапы ──
    const visiblePipes = db
      .prepare('SELECT id,name FROM pipelines ORDER BY sort_order,id')
      .all()
      .filter(p => grant.pipelineIds === null || grant.pipelineIds.includes(p.id));
    const findPipe = name => visiblePipes.find(p => lower(p.name) === lower(clean(name)));
    const noPipe = name =>
      new SheetError(
        `Воронки «${name}» нет. Есть: ${visiblePipes.map(p => p.name).join(', ') || 'нет доступных воронок'}`,
      );
    let pid,
      created = null;
    const found = findPipe(settings.pipeline);
    if (found) pid = found.id;
    else {
      if (!(grant.pipelinesAdmin && grant.pipelineIds === null))
        throw new SheetError(
          `${noPipe(settings.pipeline).message}. Создать воронку может сотрудник с правом настраивать воронки`,
        );
      let stages;
      if (settings.stages_from) {
        const src = findPipe(settings.stages_from);
        if (!src) throw noPipe(settings.stages_from);
        stages = db
          .prepare('SELECT name,color,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id')
          .all(src.id)
          .map(s => [s.name, s.color, s.kind]);
      } else {
        stages = (settings.stages ?? ['Новая']).map(n => [n, '#dce7fb', 'active']);
        stages.push(['Успешно реализовано', '#ccf2cc', 'won'], ['Закрыто и не реализовано', '#e5e7eb', 'lost']);
      }
      created = ops.createPipeline(clean(settings.pipeline), stages);
      pid = created.id;
      summary['воронка создана'] = true;
    }
    const stageRows = created
      ? created.stages
      : db.prepare('SELECT id,name,kind FROM stages WHERE pipeline_id=? ORDER BY id').all(pid);
    const stageIds = new Map(stageRows.map(s => [lower(s.name), { id: s.id, kind: s.kind }]));
    const stageConf = settings.stage ?? {};
    const firstActive = created
      ? created.stages.find(s => s.kind === 'active')?.name
      : db
          .prepare("SELECT name FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1")
          .pluck()
          .get(pid);
    const stageMap = new Map(Object.entries(stageConf.map ?? {}).map(([k, v]) => [lower(clean(k)), v]));
    const stageOf = row => {
      const raw = stageConf.column ? lower(cell(row, stageConf.column, columns)) : '';
      const name = stageMap.get(raw) ?? (stageConf.default || firstActive);
      if (!name || !stageIds.has(lower(name)))
        throw new SheetError(
          `В воронке нет этапа «${name ?? ''}» (значение «${raw}»). Этапы: ${[...stageIds.keys()].join(', ')}`,
        );
      return name;
    };
    const lostReason =
      settings.lost_reason ||
      db.prepare('SELECT name FROM loss_reasons WHERE hidden=0 ORDER BY position LIMIT 1').pluck().get() ||
      '';

    // ── свои поля сделки: варианты списков дописываются ──
    const dealFields = [];
    for (const [fname, col] of Object.entries(settings.deal_fields ?? {})) {
      const field = ops.field('deal', fname);
      readOnlyField(grant, field, 'сделки');
      const entry = { field, col, canon: null };
      dealFields.push(entry);
      if (field.field_type === 'select') {
        // варианты без повторов без учёта регистра: значение таблицы берёт написание уже существующего варианта;
        // новые варианты — до 120 знаков, всего не больше 50 (правило fieldOptions)
        const opts = JSON.parse(field.options_json || '[]');
        const canon = new Map(opts.map(o => [lower(o), o]));
        const fresh = [];
        for (const r of rows) {
          const v = val(r, col);
          if (!v || canon.has(lower(v)) || Array.from(v).length > 120) continue;
          canon.set(lower(v), v);
          fresh.push(v);
        }
        fresh.sort();
        entry.canon = canon;
        if (fresh.length) {
          if (!grant.pipelinesAdmin)
            throw new SheetError(
              `В списке поля «${field.name}» нет значений из таблицы, а добавлять варианты списка может только сотрудник с правом настраивать воронки и поля`,
            );
          if (opts.length + fresh.length > 50)
            throw new SheetError(
              `В списке поля «${field.name}» было бы больше 50 вариантов: ${opts.length} есть и ${fresh.length} новых из таблицы`,
            );
          ops.setOptions(field, [...opts, ...fresh]);
        }
      }
    }
    if ((settings.tags ?? []).join(', ').length > 1000) throw new SheetError('Теги не помещаются в 1000 знаков');

    // ── компании ──
    const innField = company.inn_field ? ops.field('company', company.inn_field) : null;
    if (innField) readOnlyField(grant, innField, 'компании');
    const innOf = row => {
      const inn = val(row, company.inn).replace(/\D/g, '');
      return inn.length === 10 || inn.length === 12 ? inn : '';
    };
    // ── контакты ──
    const matchField = matchName ? ops.field('contact', matchName) : null;
    if (matchField) readOnlyField(grant, matchField, 'контакта');
    for (const key of Object.keys(contactCols))
      if (key.startsWith('field:')) readOnlyField(grant, ops.field('contact', key.slice(6)), 'контакта');

    // ── ключи строк для поиска пачкой ──
    const parts = rows.map(row => {
      const name = cut(render(settings.deal_name, row, columns), 255);
      const values = Object.fromEntries(
        Object.entries(contactCols)
          .filter(([k]) => k !== 'name')
          .map(([k, col]) => [k, val(row, col)]),
      );
      return {
        name,
        dealKey: lower(name),
        externalId: settings.external_id ? val(row, settings.external_id) : '',
        companyName: cut(val(row, company.name), 255),
        inn: company.name ? innOf(row) : '',
        values,
        phone: formatPhone(values.phone ?? ''),
        email: lower(values.email ?? '').replace(/ /g, ''),
        matchKey: matchField ? matchKey(values[`field:${matchName}`] ?? '') : '',
      };
    });
    // с external_id по названию сверяются только строки без номера
    const byExternal = settings.external_id;
    const nameRows = parts.filter(p => !byExternal || !p.externalId);
    const existing = new Set(
      summary['воронка создана'] || !nameRows.length
        ? []
        : lookup.dealsByName([pid], nameRows.map(p => p.dealKey).filter(Boolean)).keys(),
    );
    const externalTaken = new Set(
      byExternal ? lookup.dealsByExternalId(parts.map(p => p.externalId).filter(Boolean)).keys() : [],
    );
    const noExternal = [];
    const byInn = innField
      ? new Map(
          [...lookup.entitiesByValue('company', innField.id, parts.map(p => p.inn).filter(Boolean))].map(([k, ids]) => [
            k,
            ids[0],
          ]),
        )
      : new Map();
    const byName = new Map(
      [...lookup.companiesByName(parts.filter(p => p.companyName).map(p => lower(p.companyName)))].map(([k, ids]) => [
        k,
        ids[0],
      ]),
    );
    const byPhone = lookup.contactsByPhone(parts.map(p => p.phone).filter(Boolean));
    const byEmail = lookup.contactsByEmail(parts.map(p => p.email).filter(Boolean));
    const byMatch = matchField
      ? lookup.contactsByMatchKey(matchField.id, parts.map(p => p.matchKey).filter(Boolean))
      : new Map();
    const push = (map, key, id) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      if (!map.get(key).includes(id)) map.get(key).push(id);
    };
    const indexContact = id => {
      const c = ops.contactRow(id);
      push(byPhone, c.phone, id);
      push(byPhone, c.work_phone, id);
      push(byEmail, lower(c.email), id);
    };

    const skipFill = new Set();
    const noName = [];
    const tags = (settings.tags ?? []).join(', ');
    const deny = (n, text) => report.deny(n, text);

    rows.forEach((row, i) => {
      const n = i + 1,
        part = parts[i];
      try {
        if (!part.name) return void noName.push(n);
        const external = byExternal ? part.externalId : '';
        if (byExternal && !external) noExternal.push(n);
        if (external && Array.from(external).length > 100)
          return void report.problem(n, `Внешний номер в колонке «${byExternal}» длиннее 100 знаков`);
        if (external ? externalTaken.has(external) : existing.has(part.dealKey)) {
          summary['пропущено (уже есть)']++;
          report.sample('пропущено', { строка: n, название: part.name, ...(external ? { номер: external } : {}) });
          return;
        }
        let stageName;
        try {
          stageName = stageOf(row);
        } catch (error) {
          if (error instanceof SheetError) deny(n, error.message);
          throw error;
        }
        const { id: stageId, kind } = stageIds.get(lower(stageName));
        // бюджет, как в браузерной загрузке CSV: пробелы и «₽» убираются, запятая — десятичная, округление до рубля
        const priceText = val(row, settings.price)
          .replace(/[\s\u00a0₽]/g, '')
          .replace(',', '.');
        const price = Math.round(Number(priceText || 0));
        if (!Number.isFinite(price) || price < 0 || price >= 1e12)
          deny(n, 'Бюджет должен быть числом от 0 до 999 999 999 999');

        // компания
        let companyId = null,
          linkedCompany = null,
          linkedContact = null;
        if (part.companyName) {
          const key = lower(part.companyName);
          const companyDraft = {
            phone: formatPhone(val(row, company.phone)).slice(0, 255),
            email: lower(val(row, company.email)).slice(0, 255),
            inn: part.inn,
          };
          // та же компания по ИНН, телефону, почте может быть и невидимой загружающему: берём её, не дописывая
          // (второй такой база не запишет)
          const known = part.inn ? byInn.get(part.inn) : byName.get(key);
          const foundId = known || findDuplicate(db, 'company', companyDraft)?.id;
          if (!known && foundId) linkedCompany = foundId;
          if (foundId) {
            summary['компаний найдено']++;
            companyId = foundId;
          } else {
            if (!grant.contactsImport)
              deny(n, 'Нет права загружать контакты и компании: строка создала бы новую компанию');
            companyId = ops.insertCompany(part.companyName, entityOwner, companyDraft.phone, companyDraft.email);
            if (part.inn && innField) {
              ops.setField(innField.id, companyId, part.inn);
              byInn.set(part.inn, companyId);
            }
            byName.set(key, companyId); // и с ИНН: следующая строка с тем же названием без ИНН найдёт эту компанию
            ops.entityLog('company', companyId, 'Компания создана из таблицы');
            summary['компаний новых']++;
            report.sample('компании', { строка: n, название: part.companyName });
          }
        }

        // контакт
        let contactId = null;
        const contactName = val(row, contactCols.name);
        const values = part.values;
        if (contactName || Object.values(values).some(Boolean)) {
          let cid =
            (part.matchKey && byMatch.get(part.matchKey)?.[0]) ||
            (part.phone && byPhone.get(part.phone)?.[0]) ||
            (part.email && byEmail.get(part.email)?.[0]) ||
            null;
          // тот же телефон или почта у контакта, которого загружающий не видит: сделка привязывается к нему,
          // сам контакт не дописывается (второй такой база не запишет)
          const hidden = cid
            ? null
            : findDuplicate(db, 'contact', {
                ...placePhone(values.phone || ''),
                ...(values.work_phone ? { work_phone: formatPhone(values.work_phone) } : {}),
                email: values.email ? lower(values.email) : '',
              });
          if (hidden) {
            cid = hidden.id;
            linkedContact = cid;
            skipFill.add(n);
          }
          if (cid) {
            summary['контактов найдено']++;
            if (!grant.contactsEdit) {
              skipFill.add(n);
            }
          } else {
            if (!grant.contactsImport)
              deny(n, 'Нет права загружать контакты и компании: строка создала бы нового контакта');
            cid = ops.insertContact(
              (contactName || values.phone || values.email || 'Без имени').slice(0, 255),
              companyId,
              entityOwner,
            );
            ops.contactLog(cid, 'Контакт создан из таблицы');
            summary['контактов новых']++;
            // телефон и почта в образцах не показываются: у роли без see.contact_details они скрыты
            report.sample('контакты', { строка: n, имя: contactName || 'Без имени' });
          }
          if (!skipFill.has(n)) {
            ops.fillContact(cid, values, { skipValues: [] });
            indexContact(cid);
          }
          if (part.matchKey) push(byMatch, part.matchKey, cid);
          contactId = cid;
        }

        const dealId = ops.insertDeal(
          part.name,
          stageId,
          companyId,
          contactId,
          owner,
          tags,
          price,
          kind === 'lost' ? lostReason : '',
        );
        existing.add(part.dealKey);
        if (external) {
          externalTaken.add(external);
          ops.mapExternal(dealId, external);
        }
        if (contactId) ops.linkContact(dealId, contactId);
        for (const { field, col, canon } of dealFields) {
          let raw = val(row, col);
          if (canon && raw) {
            if (Array.from(raw).length > 120 && !canon.has(lower(raw)))
              deny(n, `Поле «${field.name}»: вариант списка длиннее 120 знаков`);
            raw = canon.get(lower(raw)) ?? raw;
          }
          const checked = ops.checkValue(field, raw);
          if (checked.error) deny(n, checked.error);
          if (checked.value) ops.setField(field.id, dealId, checked.value);
        }
        ops.dealLog(dealId, `Сделка создана: загрузка из таблицы через агента (план ${planId ?? '—'})`);
        // найденные по ключам (и, может быть, невидимые загружающему): след привязки в их журнале
        if (linkedCompany)
          ops.entityLog(
            'company',
            linkedCompany,
            `Привязана к сделке #${dealId} из таблицы: тот же ИНН, телефон или почта`,
          );
        if (linkedContact)
          ops.contactLog(linkedContact, `Привязан к сделке #${dealId} из таблицы: тот же телефон или почта`);
        const lines = (settings.note ?? [])
          .map(col => [col, val(row, col)])
          .filter(([, v]) => v)
          .map(([col, v]) => `${col}: ${v}`);
        if (lines.length) ops.insertNote(dealId, lines.join('\n').slice(0, 10000));
        summary.сделок++;
        summary['по этапам'][stageName] = (summary['по этапам'][stageName] ?? 0) + 1;
        report.sample('сделки', { строка: n, название: part.name, этап: stageName });
      } catch (error) {
        if (error instanceof RowSkip) return;
        // правило поля или тегов не пропустило значение строки: проблема строки, без молчаливой потери
        if (error instanceof SheetError) return void report.problem(n, error.message);
        throw error;
      }
    });
    if (noName.length) report.warn(`Строки без названия сделки пропущены: ${rowList(noName)}`);
    if (noExternal.length)
      report.warn(
        `Строки без номера в колонке «${byExternal}» сверены с воронкой по названию сделки: ${rowList(noExternal)}`,
      );
    if (skipFill.size)
      report.warn(
        `Найденные контакты не дополнены: у роли нет права редактировать контакты (строки ${rowList([...skipFill])})`,
      );
  }
}
