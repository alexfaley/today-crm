#!/usr/bin/env python3
"""Сверка выгрузки прежней CRM и базы today CRM после amo_load.py. Печатает только числа и расхождения, без персональных данных.

  python3 -I tools/import/amo_verify.py <папка выгрузки> <база.db> [сколько сделок сверить поле в поле, по умолчанию 20] [--reuse map.json ...]
      [--owner email] [--archive] [--name «Название воронки»] [--no-files]   — те же ключи, что у amo_load.py: сверка их тоже проверяет
Считает только то, что относится к этой выгрузке (по map.json), поэтому годится и для базы, где уже есть другие воронки.
--reuse: map.json прошлых переносов — примечания и задачи оттуда считаются уже перенесёнными.
Код выхода 1, если есть расхождения.
"""
import json
import os
import random
import sqlite3
import sys
from collections import Counter


def main():
    args, reuse, opt = [], [], {}
    it = iter(sys.argv[1:])
    for x in it:
        if x == "--reuse":
            reuse.append(next(it))
        elif x in ("--owner", "--name"):
            opt[x] = next(it)
        elif x in ("--archive", "--no-files", "--open-files-only"):
            opt[x] = True
        else:
            args.append(x)
    exp, dbp = args[0], args[1]
    sample = int(args[2]) if len(args) > 2 else 20
    old = {"notes": {}, "tasks": {}}
    for path in reuse:
        o = json.load(open(path, encoding="utf-8"))
        for k in old:
            old[k].update(o.get(k, {}))
    load = lambda n: json.load(open(os.path.join(exp, n + ".json"), encoding="utf-8"))
    m, leads, contacts, companies, notes, tasks, events, pipeline = (load(n) for n in ("map", "leads", "contacts", "companies", "notes", "tasks", "events", "pipeline"))
    db = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
    one = lambda sql, *a: db.execute(sql, a).fetchone()[0]
    problems = []

    def check(label, src, crm):
        ok = src == crm
        print(f"{'OK ' if ok else 'НЕ СХОДИТСЯ'} {label}: было {src} · today CRM {crm}")
        if not ok:
            problems.append(label)

    pid = one("SELECT id FROM pipelines WHERE name=?", opt.get("--name") or pipeline["name"])
    check("воронка в архиве", bool(opt.get("--archive")), one("SELECT archived_at IS NOT NULL FROM pipelines WHERE id=?", pid) == 1)
    check("сделки", len(leads), one("SELECT COUNT(*) FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=? AND d.deleted_at IS NULL", pid))
    names = {s["id"]: s["name"] for s in pipeline["_embedded"]["statuses"]}
    src_by_stage = Counter(names[l["status_id"]] for l in leads)
    crm_by_stage = Counter(dict(db.execute("SELECT s.name, COUNT(*) FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=? GROUP BY s.name", (pid,)).fetchall()))
    for name in sorted(set(src_by_stage) | set(crm_by_stage)):
        check(f"  этап «{name}»", src_by_stage.get(name, 0), crm_by_stage.get(name, 0))
    deal_ids = list(m["deals"].values())
    inn = lambda ids: f"({','.join(str(int(i)) for i in ids) or 'NULL'})"
    alive = lambda tbl, ids: one(f"SELECT COUNT(*) FROM {tbl} WHERE deleted_at IS NULL AND id IN {inn(ids)}")
    check("контакты", len(contacts), alive("contacts", [m["contacts"][str(c["id"])] for c in contacts if str(c["id"]) in m["contacts"]]))
    check("компании", len(companies), alive("companies", [m["companies"][str(c["id"])] for c in companies if str(c["id"]) in m["companies"]]))
    check("связи сделка–контакт", sum(len(l.get("_embedded", {}).get("contacts", [])) for l in leads), one(f"SELECT COUNT(*) FROM deal_contacts WHERE deal_id IN {inn(deal_ids)}"))
    nt = Counter(n["note_type"] for n in notes["leads"])
    check("примечания сделок (текст)", sum(v for k, v in nt.items() if k not in ("attachment", "call_in", "call_out")), one(f"SELECT COUNT(*) FROM notes WHERE deal_id IN {inn(deal_ids)}"))
    check("звонки", nt.get("call_in", 0) + nt.get("call_out", 0), one(f"SELECT COUNT(*) FROM deal_communications WHERE deal_id IN {inn(deal_ids)}"))
    done = lambda kind, item: str(item["id"]) in m[kind] or str(item["id"]) in old[kind]
    att = [n for k in notes for n in notes[k] if n["note_type"] == "attachment"]
    # файлы, которых в прежней CRM уже нет (404: их стёрла ежемесячная очистка файлов закрытых сделок), перенести нельзя
    gone_path = os.path.join(exp, "files_failed.json")
    # 400 — файл в хранилище прежней CRM повреждён: повторная выгрузка даёт тот же отказ (гепарды)
    gone = {str(f["note_id"]) for f in json.load(open(gone_path, encoding="utf-8")) if any(c in str(f.get("error")) for c in (" 404 ", " 400 "))} if os.path.exists(gone_path) else set()
    if gone:
        print(f"ИНФО файлов в прежней CRM уже нет или не отдаются (404, 400), не переносятся: {len(gone)}")
    if opt.get("--no-files"):
        print(f"ИНФО файлы не переносятся (--no-files): {len(att)}")
        check("файлы", 0, sum(1 for n in att if str(n["id"]) in m["notes"]))
    else:
        if opt.get("--open-files-only"):
            closed = {l["id"] for l in leads if l.get("status_id") in (142, 143)}
            skipped = {str(n["id"]) for n in notes["leads"] if n["note_type"] == "attachment" and n["entity_id"] in closed}
            print(f"ИНФО файлы закрытых сделок не переносятся (--open-files-only): {len(skipped)}")
            gone |= skipped
        check("файлы", len([n for n in att if str(n["id"]) not in gone]), sum(1 for n in att if done("notes", n)))
    en = [n for k in ("contacts", "companies") for n in notes[k] if n["note_type"] != "attachment"]
    check("примечания контактов и компаний", len(en), sum(1 for n in en if done("notes", n)))
    check("задачи", len(tasks), sum(1 for t in tasks if done("tasks", t)))
    new_tasks = [m["tasks"][str(t["id"])] for t in tasks if str(t["id"]) in m["tasks"]]
    if opt.get("--owner"):
        uid = one("SELECT id FROM users WHERE email=?", opt["--owner"].lower())
        check(f"сделки на {opt['--owner']}", len(deal_ids), one(f"SELECT COUNT(*) FROM deals WHERE owner_id=? AND id IN {inn(deal_ids)}", uid))
        check(f"новые задачи на {opt['--owner']}", len(new_tasks), one(f"SELECT COUNT(*) FROM tasks WHERE owner_id=? AND id IN {inn(new_tasks)}", uid))
    check("открытые задачи (новые)", sum(1 for t in tasks if not t["is_completed"] and str(t["id"]) in m["tasks"]), one(f"SELECT COUNT(*) FROM tasks WHERE completed_at IS NULL AND id IN {inn(new_tasks)}"))
    # «Неразобранное» прежней CRM (type 1) этапом не переносится: выход из него — появление сделки в воронке
    # и этапы, удалённые из воронки в прежней CRM (их нет в pipeline.json, названия не отдаются: КРЕДО)
    known = {st["id"] for st in pipeline["_embedded"]["statuses"]}
    status = lambda e, side: (e.get(side) or [{}])[0].get("lead_status", {})
    unsorted = {st["id"] for st in pipeline["_embedded"]["statuses"] if st.get("type") == 1} | {
        status(e, side).get("id") for e in events for side in ("value_after", "value_before")
        if status(e, side).get("pipeline_id") == pipeline["id"] and status(e, side).get("id") not in known}
    inside = sum(1 for e in events if e["type"] == "lead_status_changed"
                 and status(e, "value_after").get("pipeline_id") == pipeline["id"]
                 and status(e, "value_before").get("pipeline_id") == pipeline["id"]
                 and status(e, "value_after").get("id") not in unsorted and status(e, "value_before").get("id") not in unsorted)
    from_unsorted = sum(1 for e in events if e["type"] == "lead_status_changed" and status(e, "value_before").get("id") in unsorted
                        and status(e, "value_after").get("pipeline_id") == pipeline["id"] and status(e, "value_after").get("id") not in unsorted)
    crm_changes = one(f"SELECT COUNT(*) FROM deal_stage_history WHERE from_stage_id IS NOT NULL AND deal_id IN {inn(deal_ids)}")
    if from_unsorted:
        # выход из «Неразобранного» у сделки, у которой этап уже был, загрузчик пишет сменой «прежний этап → новый»
        print(f"ИНФО выходов из «Неразобранного» или удалённого этапа: {from_unsorted} — каждый либо начало истории, либо смена с прежнего этапа")
        check("смены этапов внутри воронки", True, inside <= crm_changes <= inside + from_unsorted)
    else:
        check("смены этапов внутри воронки", inside, crm_changes)
    check("у каждой сделки история заканчивается текущим этапом", len(leads), one(
        f"SELECT COUNT(*) FROM deals d WHERE d.id IN {inn(deal_ids)} AND d.stage_id=(SELECT h.to_stage_id FROM deal_stage_history h WHERE h.deal_id=d.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1)"))

    # заполненность своих полей
    fields = json.load(open(os.path.join(exp, "custom_fields.json"), encoding="utf-8"))
    for ent, items, key in (("leads", leads, "deals"), ("contacts", contacts, "contacts"), ("companies", companies, "companies")):
        for f in fields[ent]:
            new = m["fields"].get(str(f["id"]))
            if not new:
                continue
            ids = [m[key][str(x["id"])] for x in items for v in (x.get("custom_fields_values") or [])
                   if v["field_id"] == f["id"] and any(str(i.get("value", "")).strip() for i in v.get("values") or [])]
            crm_n = one(f"SELECT COUNT(*) FROM custom_field_values WHERE field_id=? AND trim(value)<>'' AND entity_id IN {inn(ids)}", new) if ids else 0
            check(f"  поле {ent} «{f['name']}»: заполнено в прежней CRM и есть в today CRM", len(ids), crm_n)

    # выборочно поле в поле
    random.seed(17)
    bad = 0
    # пустое имя загрузчик заменяет так же: «Без имени», «Без названия», «Сделка N»
    contact_name = {c["id"]: (c.get("name") or "Без имени")[:255] for c in contacts}
    company_name = {c["id"]: (c.get("name") or "Без названия")[:255] for c in companies}
    for l in random.sample(leads, min(sample, len(leads))):
        d = db.execute("""SELECT d.name, s.name, d.price, d.tags, c.name, co.name FROM deals d JOIN stages s ON s.id=d.stage_id
                          LEFT JOIN contacts c ON c.id=d.contact_id LEFT JOIN companies co ON co.id=d.company_id WHERE d.id=?""", (m["deals"][str(l["id"])],)).fetchone()
        emb = l.get("_embedded", {})
        main = next((c for c in emb.get("contacts", []) if c.get("is_main")), (emb.get("contacts") or [None])[0])
        want = ((l.get("name") or f"Сделка {l['id']}")[:255], names[l["status_id"]], int(l.get("price") or 0), ",".join(t["name"] for t in emb.get("tags", [])),
                contact_name.get(main["id"]) if main else None, company_name.get(emb["companies"][0]["id"]) if emb.get("companies") else None)
        if tuple(d) != want:
            bad += 1
            print(f"НЕ СХОДИТСЯ сделка #{l['id']}: поля {[i for i in range(6) if d[i] != want[i]]}")
    check(f"сделки поле в поле (выборка {min(sample, len(leads))})", 0, bad)
    print("ИТОГ:", "всё сходится" if not problems else f"расхождений {len(problems)}")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
