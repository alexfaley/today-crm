#!/usr/bin/env python3
"""Обновить существующие сделки по строкам таблицы: перевести на этап, дописать теги, дописать пустые поля контакта.

  python3 -I tools/import/sheet_update_deals.py <настройки.json> <строки.csv|json> <база.db> [--apply]

Без --apply ничего не пишет: показывает план и что найдено по каждой строке. Всё в одной транзакции: ошибка в любой
строке — в базу не пишется ничего. Повтор безопасен: сделка на нужном этапе не двигается, тег не дублируется, у контакта
заполняются только пустые поля. Правки идут от сотрудника actor: смена этапа и тегов попадает в историю сделки,
как при работе в интерфейсе.

Настройки (пример — examples/update_deals.json):
  "actor":       почта сотрудника, от чьего имени правки (обязательно; удобно завести учётку «Claude» или «Импорт»)
  "find":        как найти сделки строки, одно из:
                   {"deal_id": "колонка"} или {"deal_id": ["колонка", "колонка"]} — номера сделок прямо в таблице;
                   {"deal_name": "колонка"} — точное название сделки;
                   {"contact_phone" | "contact_email" | "contact_field:<поле>": "колонка"} — все сделки контакта
                 и "pipelines": ["Воронка", ...] — где искать (для deal_id — проверка, что сделка в этих воронках)
  "check_name":  колонка с именем человека: в названии сделки должно встретиться слово из неё (страховка от промаха)
  "stage":       этап, на который перевести (в каждой воронке свой с этим названием)
  "create_stage_after": если этапа нет в воронке — создать его сразу после этого этапа, цвет — как у этапа
                 с тем же названием в другой воронке
  "add_tags":    ["тег", ...]
  "contact":     {"fill": {"phone": "колонка", "email": "колонка", "position": "колонка",
                           "field:<своё поле контакта>": "колонка"},
                  "create_name": "колонка"} — если у сделки нет контакта, создать его с этим именем
  "skip_closed": true — не трогать закрытые сделки (успех, отказ); по умолчанию true

Перед боевой базой: копия базы, прогон с --apply на копии, просмотр, резервная копия, потом живая база
(подробно — README.md рядом).
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from crm_db import Crm, cell, clean, is_empty, match_key, read_rows  # noqa: E402

FIND_KEYS = ("deal_id", "deal_name", "contact_phone", "contact_email")


def find_deals(crm, conf, row, pipelines):
    """Сделки строки: [(id, pipeline_id)] в нужных воронках, без удалённых."""
    find = conf["find"]
    keys = [k for k in find if k in FIND_KEYS or k.startswith("contact_field:")]
    if len(keys) != 1:
        raise SystemExit("В find нужен ровно один способ поиска: " + ", ".join(FIND_KEYS) + " или contact_field:<поле>")
    key = keys[0]
    columns = find[key] if isinstance(find[key], list) else [find[key]]
    values = [cell(row, c) for c in columns]
    values = [v for v in values if not is_empty(v)]
    marks = ",".join("?" * len(pipelines))
    base = (f"SELECT d.id,s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id "
            f"WHERE d.deleted_at IS NULL AND s.pipeline_id IN ({marks})")
    found = []
    for v in values:
        if key == "deal_id":
            if not v.isdigit():
                raise SystemExit(f"«{v}» в колонке {columns} — не номер сделки")
            rows = crm.q(base + " AND d.id=?", *pipelines, int(v)).fetchall()
            if not rows:
                raise SystemExit(f"Сделки {v} нет в воронках {pipelines} или она удалена")
        elif key == "deal_name":
            rows = crm.q(base + " AND lower(d.name)=lower(?)", *pipelines, v).fetchall()
        else:
            if key == "contact_phone":
                from phones import format_phone
                where, param = "(c.phone=? OR c.work_phone=?)", (format_phone(v), format_phone(v))
            elif key == "contact_email":
                where, param = "lower(c.email)=lower(?)", (v.replace(" ", ""),)
            else:
                fid, _ = crm.field("contact", key.split(":", 1)[1])
                ids = crm.contacts_by_field(fid).get(match_key(v), [])
                where, param = "c.id IN (SELECT value FROM json_each(?))", (json.dumps(ids),)
            rows = crm.q(base + " AND d.id IN (SELECT dc.deal_id FROM deal_contacts dc JOIN contacts c ON c.id=dc.contact_id "
                         f"WHERE c.deleted_at IS NULL AND {where} UNION SELECT d2.id FROM deals d2 JOIN contacts c "
                         f"ON c.id=d2.contact_id WHERE c.deleted_at IS NULL AND {where})", *pipelines, *param, *param).fetchall()
        found += [(r["id"], r["pipeline_id"]) for r in rows]
    return list(dict.fromkeys(found))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("config")
    ap.add_argument("rows")
    ap.add_argument("db")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    conf = json.load(open(a.config, encoding="utf-8"))
    rows = read_rows(a.rows)
    if not conf.get("actor"):
        raise SystemExit("В настройках нет actor — почты сотрудника, от чьего имени правки")
    crm = Crm(a.db, conf["actor"])
    plan = {"строк": len(rows), "сделок найдено": 0, "переведено": 0, "уже на этапе": 0, "закрытые пропущены": 0,
            "тег поставлен": 0, "этапы созданы": [], "контактов создано": 0, "полей контакта дописано": 0,
            "полей уже было": 0, "строки без сделок": [], "строки": []}
    try:
        crm.begin()
        pipelines = [crm.pipeline(name) for name in conf["find"].get("pipelines", [])]
        if not pipelines:
            raise SystemExit("В find.pipelines перечислите воронки, где искать сделки")
        target = {}
        if conf.get("stage"):
            for pid in pipelines:
                sid = crm.stage(pid, conf["stage"])
                if not sid:
                    if not conf.get("create_stage_after"):
                        raise SystemExit(f"В воронке {pid} нет этапа «{conf['stage']}»; создать — create_stage_after")
                    sid = crm.add_stage_after(pid, conf["stage"], conf["create_stage_after"], crm.stage_color(conf["stage"]))
                    plan["этапы созданы"].append({"воронка": pid, "этап": sid})
                target[pid] = sid
        skip_closed = conf.get("skip_closed", True)
        contact_conf = conf.get("contact") or {}
        for n, row in enumerate(rows, 1):
            deals = find_deals(crm, conf, row, pipelines)
            label = cell(row, conf["check_name"]) if conf.get("check_name") else f"строка {n}"
            if not deals:
                plan["строки без сделок"].append(label)
                continue
            report = {"строка": n, "сделки": []}
            contact_id = None
            for did, pid in deals:
                d = crm.one("SELECT d.name,d.stage_id,d.contact_id,d.company_id,d.owner_id,s.kind,s.name stage "
                            "FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=?", did)
                if conf.get("check_name"):
                    words = [w for w in clean(row[conf["check_name"]]).lower().replace("(", " ").replace(")", " ").split()
                             if len(w) > 3]
                    if words and not any(w in d["name"].lower() for w in words):
                        raise SystemExit(f"Сделка {did} «{d['name']}» не похожа на «{label}» — проверьте сопоставление")
                plan["сделок найдено"] += 1
                if skip_closed and d["kind"] != "active":
                    plan["закрытые пропущены"] += 1
                    continue
                if pid in target:
                    if d["stage_id"] == target[pid]:
                        plan["уже на этапе"] += 1
                    else:
                        crm.move(did, target[pid])
                        plan["переведено"] += 1
                if conf.get("add_tags") and crm.add_tags(did, conf["add_tags"]):
                    plan["тег поставлен"] += 1
                if contact_conf:
                    cid = d["contact_id"] or contact_id
                    if not cid and contact_conf.get("create_name"):
                        name = cell(row, contact_conf["create_name"])
                        cid = crm.q("INSERT INTO contacts (name,company_id,owner_id) VALUES (?,?,?)",
                                    name[:255], d["company_id"], d["owner_id"]).lastrowid
                        crm.contact_log(cid, "Контакт создан из таблицы")
                        plan["контактов создано"] += 1
                    if cid and d["contact_id"] != cid:
                        crm.q("UPDATE deals SET contact_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", cid, did)
                    if cid:
                        crm.q("INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)", did, cid)
                        contact_id = cid
                report["сделки"].append({"сделка": did, "было": d["stage"], "контакт": contact_id})
            if contact_id and contact_conf.get("fill"):
                values = {key: row.get(col, "") for key, col in contact_conf["fill"].items()}
                filled, kept = crm.fill_contact(contact_id, values)
                if filled:
                    crm.contact_log(contact_id, "Дописано из таблицы: " + ", ".join(filled))
                plan["полей контакта дописано"] += len(filled)
                plan["полей уже было"] += kept
            plan["строки"].append(report)
        crm.finish(a.apply)
        plan["записано"] = a.apply
    except BaseException:
        crm.db.rollback()
        raise
    print(json.dumps(plan, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    sys.exit(main())
