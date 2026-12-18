#!/usr/bin/env python3
"""Новые сделки из строк таблицы: воронка (если её нет), компании, контакты, сделки, свои поля, примечания.

  python3 -I tools/import/sheet_new_deals.py <настройки.json> <строки.csv|json> <база.db> [--apply]

Без --apply ничего не пишет, только показывает план. Всё в одной транзакции. Повтор не плодит дубли: воронку и этапы
находит, компанию находит по ИНН (или по точному названию), контакт — по Telegram, телефону или почте, сделку с тем же
названием в этой воронке пропускает. Загрузка — это не правка: история полей не пишется, у сделки — строка
«Сделка создана: …» в ленте.

Настройки (пример — examples/new_deals.json):
  "pipeline":     название воронки; нет такой — создаётся
  "stages_from":  воронка-образец: новая воронка получает её этапы с цветами (или "stages": ["Этап", ...])
  "actor":        почта сотрудника — автор записей в ленте (обязательно)
  "owner":        почта ответственного за сделки, контакты и компании (по умолчанию actor)
  "deal_name":    шаблон названия: "{Компания} — {Имя}" (в фигурных скобках — колонки таблицы)
  "stage":        {"column": "колонка", "map": {"значение": "этап", ...}, "default": "этап"} или просто "этап"
  "tags":         ["тег", ...] — теги всех сделок
  "price":        колонка с бюджетом (число)
  "company":      {"name": "колонка", "inn": "колонка", "inn_field": "своё поле компании для ИНН",
                   "phone": "колонка", "email": "колонка"}
  "contact":      {"name": "колонка", "position": "колонка", "phone": "колонка", "email": "колонка",
                   "field:<своё поле контакта>": "колонка", "match_field": "поле контакта для поиска дублей (tg)"}
  "deal_fields":  {"своё поле сделки": "колонка"} — поле типа «список» получает новые варианты само
  "note":         ["колонка", ...] — эти колонки идут в примечание сделки строками «Колонка: значение»
  "skip_values":  ["не нашла", ...] — значения, которые считать пустыми (плюс «-», «—», «нет»)
  "lost_reason":  причина отказа для сделок, попавших на этап «Закрыто и не реализовано» (по умолчанию первая из
                  справочника)
  "external_id":  колонка с номером сделки во внешней системе — только у загрузки через агента (сервер,
                  docs/dev/import.md): повтор узнаётся по номеру, а не по названию. Этот скрипт ключ не поддерживает
                  и с ним останавливается, чтобы не сверять по названию молча

Перед боевой базой: копия базы, прогон с --apply на копии, просмотр, резервная копия, потом живая база
(подробно — README.md рядом).
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from crm_db import Crm, cell, clean, is_empty, match_key, normalize, read_rows, render  # noqa: E402
from phones import format_phone  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("config")
    ap.add_argument("rows")
    ap.add_argument("db")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    conf = json.load(open(a.config, encoding="utf-8"))
    rows = read_rows(a.rows)
    for key in ("pipeline", "actor", "deal_name"):
        if not conf.get(key):
            raise SystemExit(f"В настройках нет «{key}»")
    if conf.get("external_id"):
        raise SystemExit("«external_id» поддерживает только загрузка через агента: здесь повтор узнаётся по названию")
    crm = Crm(a.db, conf["actor"], quiet=True)
    skip = conf.get("skip_values", [])
    val = lambda row, col: "" if not col or is_empty(cell(row, col), skip) else cell(row, col)
    plan = {"строк": len(rows), "воронка создана": False, "компаний новых": 0, "компаний найдено": 0,
            "контактов новых": 0, "контактов найдено": 0, "сделок": 0, "пропущено (уже есть)": 0, "по этапам": {}}
    try:
        crm.begin()
        owner = crm.user(conf.get("owner") or conf["actor"])

        # ── воронка и этапы ──
        row = crm.one("SELECT id FROM pipelines WHERE lower(name)=lower(?)", clean(conf["pipeline"]))
        if row:
            pid = row["id"]
        else:
            pid = crm.q("INSERT INTO pipelines (name,sort_order) VALUES (?,(SELECT COUNT(*) FROM pipelines))",
                        clean(conf["pipeline"])).lastrowid
            if conf.get("stages_from"):
                src = crm.pipeline(conf["stages_from"])
                stages = [(r["name"], r["color"], r["kind"]) for r in
                          crm.q("SELECT name,color,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id", src)]
            else:
                names = conf.get("stages") or ["Новая"]
                stages = [(n, "#dce7fb", "active") for n in names]
                stages += [("Успешно реализовано", "#ccf2cc", "won"), ("Закрыто и не реализовано", "#e5e7eb", "lost")]
            for i, (name, color, kind) in enumerate(stages):
                crm.q("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)", pid, name, color, i, kind)
            plan["воронка создана"] = True
        stage_ids = {r["name"].lower(): (r["id"], r["kind"]) for r in crm.q("SELECT id,name,kind FROM stages WHERE pipeline_id=?", pid)}
        stage_conf = conf.get("stage") or {}
        if isinstance(stage_conf, str):
            stage_conf = {"default": stage_conf}
        first_active = crm.one("SELECT name FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1", pid)["name"]
        stage_map = {clean(k).lower(): v for k, v in (stage_conf.get("map") or {}).items()}

        def stage_of(row):
            raw = cell(row, stage_conf["column"]).lower() if stage_conf.get("column") else ""
            name = stage_map.get(raw, stage_conf.get("default") or first_active)
            if name.lower() not in stage_ids:
                raise SystemExit(f"В воронке нет этапа «{name}» (значение «{raw}»). Этапы: {', '.join(stage_ids)}")
            return name

        lost_reason = conf.get("lost_reason") or (crm.one("SELECT name FROM loss_reasons WHERE hidden=0 ORDER BY position") or {"name": ""})["name"]

        # ── свои поля сделки: варианты списков дописываются ──
        deal_fields = {}
        for fname, col in (conf.get("deal_fields") or {}).items():
            fid, ftype = crm.field("deal", fname)
            deal_fields[fid] = (col, ftype)
            if ftype == "select":
                opts = json.loads(crm.one("SELECT options_json FROM custom_fields WHERE id=?", fid)["options_json"] or "[]")
                new = sorted({val(r, col) for r in rows if val(r, col)} - set(opts))
                if new:
                    crm.q("UPDATE custom_fields SET options_json=? WHERE id=?", json.dumps(opts + new, ensure_ascii=False), fid)

        # ── компании ──
        comp = conf.get("company") or {}
        inn_field = crm.field("company", comp["inn_field"])[0] if comp.get("inn_field") else None
        by_inn = {}
        if inn_field:
            by_inn = {clean(r["value"]): r["entity_id"] for r in crm.q(
                "SELECT v.value,v.entity_id FROM custom_field_values v JOIN companies c ON c.id=v.entity_id AND c.deleted_at IS NULL "
                "WHERE v.field_id=?", inn_field) if clean(r["value"])}

        def company(row):
            name = val(row, comp.get("name"))
            if not name:
                return None
            inn = re.sub(r"\D", "", val(row, comp.get("inn")))
            inn = inn if len(inn) in (10, 12) else ""
            if inn and inn in by_inn:
                plan["компаний найдено"] += 1
                return by_inn[inn]
            if not inn:
                found = crm.one("SELECT id FROM companies WHERE deleted_at IS NULL AND lower(name)=lower(?)", name)
                if found:
                    plan["компаний найдено"] += 1
                    return found["id"]
            cid = crm.q("INSERT INTO companies (name,owner_id,phone,email) VALUES (?,?,?,?)", name[:255], owner,
                        format_phone(val(row, comp.get("phone")))[:255], val(row, comp.get("email")).lower()[:255]).lastrowid
            if inn and inn_field:
                crm.set_field(inn_field, cid, inn)
                by_inn[inn] = cid
            crm.q("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('company',?,?,?)", cid, crm.actor, "Компания создана из таблицы")
            plan["компаний новых"] += 1
            return cid

        # ── контакты ──
        cont = dict(conf.get("contact") or {})
        match_name = cont.pop("match_field", None)
        match_field = crm.field("contact", match_name)[0] if match_name else None
        by_match = crm.contacts_by_field(match_field) if match_field else {}

        def contact(row, company_id):
            name = val(row, cont.get("name"))
            values = {k: val(row, col) for k, col in cont.items() if k != "name"}
            phone = format_phone(values.get("phone", ""))
            email = values.get("email", "").lower().replace(" ", "")
            if not name and not any(values.values()):
                return None
            existing = None
            key = match_key(values.get(f"field:{match_name}", "")) if match_field else ""
            if key and by_match.get(key):
                existing = {"id": by_match[key][0]}
            if not existing and phone:
                existing = crm.one("SELECT id FROM contacts WHERE deleted_at IS NULL AND (phone=? OR work_phone=?)", phone, phone)
            if not existing and email:
                existing = crm.one("SELECT id FROM contacts WHERE deleted_at IS NULL AND lower(email)=?", email)
            if existing:
                plan["контактов найдено"] += 1
                cid = existing["id"]
            else:
                cid = crm.q("INSERT INTO contacts (name,company_id,owner_id) VALUES (?,?,?)",
                            (name or values.get("phone") or values.get("email") or "Без имени")[:255], company_id, owner).lastrowid
                crm.contact_log(cid, "Контакт создан из таблицы")
                plan["контактов новых"] += 1
            crm.fill_contact(cid, values)
            if key:
                by_match.setdefault(key, []).append(cid)
            return cid

        # ── сделки ──
        existing = {r["name"].lower() for r in crm.q(
            "SELECT d.name FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=? AND d.deleted_at IS NULL", pid)}
        tags = ", ".join(conf.get("tags") or [])
        for row in rows:
            name = render(conf["deal_name"], row)[:255]
            if not name:
                continue
            if name.lower() in existing:
                plan["пропущено (уже есть)"] += 1
                continue
            existing.add(name.lower())
            stage_name = stage_of(row)
            sid, kind = stage_ids[stage_name.lower()]
            plan["по этапам"][stage_name] = plan["по этапам"].get(stage_name, 0) + 1
            company_id = company(row)
            contact_id = contact(row, company_id)
            price = re.sub(r"[^\d]", "", val(row, conf.get("price")))
            did = crm.q("INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,tags,price,loss_reason) VALUES (?,?,?,?,?,?,?,?)",
                        name, sid, company_id, contact_id, owner, tags, int(price or 0), lost_reason if kind == "lost" else "").lastrowid
            if contact_id:
                crm.q("INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)", did, contact_id)
            for fid, (col, ftype) in deal_fields.items():
                v = normalize(val(row, col), ftype)
                if v:
                    crm.set_field(fid, did, v)
            crm.q("INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)", did, crm.actor,
                  f"Сделка создана: загрузка из таблицы ({os.path.basename(a.rows)})")
            lines = [f"{col}: {val(row, col)}" for col in conf.get("note") or [] if val(row, col)]
            if lines:
                crm.q("INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,?)", did, crm.actor, "\n".join(lines)[:10000])
            plan["сделок"] += 1
        crm.finish(a.apply)
        plan["записано"] = a.apply
    except BaseException:
        crm.db.rollback()
        raise
    print(json.dumps(plan, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    sys.exit(main())
