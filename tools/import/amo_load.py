#!/usr/bin/env python3
"""Загрузка выгрузки прежней CRM (amo_export.py) в базу today CRM.

  python3 -I tools/import/amo_load.py <папка выгрузки> <база.db> <папка вложений> [--users users.json] [--reuse map.json ...]
      [--owner email] [--member-role «Роль»] [--archive] [--name «Название воронки»]

--owner (полный переезд): ответственный во всех сделках и задачах — этот сотрудник;
у контактов и компаний остаются сопоставленные по --users, остальные — тоже на него. --archive — воронка сразу в архиве.
--name — своё название воронки вместо названия в прежней CRM. --no-files — вложения не переносятся (например, у архивных воронок).
--open-files-only — только вложения открытых сделок (и контактов, компаний). Сжатые tools/import/amo_compress_files.py файлы берут имя из files_converted.json.

--reuse: дозагрузка ещё одной воронки в рабочую базу. map.json прошлых переносов: контакты и компании, которые уже
перенесены и не удалены, не создаются заново — в них дописываются только пустые поля (правки команды в CRM остаются).
Примечания и задачи с теми же id второй раз не создаются. Новая воронка встаёт последней.

База должна быть создана схемой today CRM (из корня проекта: node -e "import('./server/db.js').then(m=>m.createDb(p).close())").
Переносит: воронку и этапы с цветами, свои поля сделок, контактов и компаний (без служебных UTM-меток)
с вариантами списков, компании, контакты, сделки и их связи, примечания, звонки, вложения, задачи, историю этапов
с исходными датами. Пользователей сопоставляет по id прежней CRM из --users (json: [{src_id, name, email, role, password, role_name?}]).
Новым сотрудникам ставит роль (tools/import/user_roles.py): role_name из файла, иначе admin → владелец, иначе --member-role
(по умолчанию «Сотрудник»); роли нет или её нельзя назначить — загрузка останавливается.
Пишет map.json рядом с выгрузкой: id прежней CRM → id today CRM, для сверки и обратной записи.
Телефоны контактов (tools/import/phones.py): по маске +7 (___) ___-__-__, мобильный — в «Мобильный», городской —
в «Рабочий»; номера из имени, своих полей «Телефон…» и примечаний (контакта и его сделок) — в пустые поля; лишние номера —
в примечание контакта. Почта — строчными, без пробелов.
"""
import argparse
import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import sys
import time

# свой модуль рядом (запуск с -I не добавляет папку скрипта в путь поиска)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dup_keys import register_duplicate_functions  # noqa: E402
from phones import Phones, contact_phones  # noqa: E402
from user_roles import DEFAULT_MEMBER_ROLE, insert_user  # noqa: E402

TRACKING = "tracking_data"
BUILTIN = {"contacts": {"POSITION": "position", "PHONE": "phone", "EMAIL": "email"},
           "companies": {"PHONE": "phone", "EMAIL": "email", "WEB": "website", "ADDRESS": "address"}}
ENTITY = {"leads": "deal", "contacts": "contact", "companies": "company"}
TYPE_MAP = {"text": "text", "textarea": "text", "multitext": "text", "numeric": "number", "date": "date", "birthday": "date",
            "date_time": "date", "url": "url", "select": "select", "multiselect": "select", "radiobutton": "select",
            "checkbox": "select", "streetaddress": "text", "smart_address": "text", "legal_entity": "text"}
LOST_NAMES = ("закрыто и не реализовано",)


def ts(unix):
    if unix in (None, 0, ""):
        return None
    return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(int(unix)))


def iso(unix):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(int(unix))) if unix else None


def hash_password(password):
    # как в today CRM: scrypt(N=16384, r=8, p=1, 64 байта), соль — hex-строка
    salt = secrets.token_hex(16)
    return f"{salt}:{hashlib.scrypt(password.encode(), salt=salt.encode(), n=16384, r=8, p=1, dklen=64).hex()}"


def field_value(f, field_type):
    values = [v for v in (f.get("values") or []) if v.get("value") not in (None, "")]
    if not values:
        return ""
    if field_type == "date":
        v = values[0]["value"]
        return time.strftime("%Y-%m-%d", time.gmtime(int(v) + 3 * 3600)) if str(v).lstrip("-").isdigit() else str(v)[:10]
    if f.get("field_type") == "checkbox":
        return "да" if values[0]["value"] in (True, 1, "1", "true") else "нет"
    return ", ".join(str(v["value"]).strip() for v in values)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("export")
    ap.add_argument("db")
    ap.add_argument("uploads")
    ap.add_argument("--users")
    ap.add_argument("--reuse", action="append", default=[])
    ap.add_argument("--owner")
    ap.add_argument("--member-role", default=DEFAULT_MEMBER_ROLE)
    ap.add_argument("--archive", action="store_true")
    ap.add_argument("--name")
    ap.add_argument("--no-files", action="store_true")
    ap.add_argument("--open-files-only", action="store_true")
    a = ap.parse_args()
    load = lambda name: json.load(open(os.path.join(a.export, name + ".json"), encoding="utf-8"))
    pipeline, cf, leads, contacts, companies = load("pipeline"), load("custom_fields"), load("leads"), load("contacts"), load("companies")
    notes, tasks, events, account = load("notes"), load("tasks"), load("events"), load("account")
    os.makedirs(a.uploads, exist_ok=True)

    db = sqlite3.connect(a.db, timeout=30)  # CRM пишет в ту же базу: подождать, а не падать
    db.execute("PRAGMA foreign_keys = ON")
    db.create_function("crm_actor", 0, lambda: None)
    db.create_function("crm_quiet", 0, lambda: 1)  # перенос не пишет историю полей: загрузка — не правка
    register_duplicate_functions(db)  # триггеры защиты от дублей (server/duplicate-guard.js)
    db.execute("BEGIN")
    q = lambda sql, *args: db.execute(sql, args)
    mapping = {"users": {}, "stages": {}, "fields": {}, "companies": {}, "contacts": {}, "deals": {}, "notes": {}, "tasks": {}}
    # ── уже перенесённое прошлыми запусками ──
    reused = {"companies": set(), "contacts": set()}
    seen_before = {"notes": {}, "tasks": {}}
    table = {"companies": "companies", "contacts": "contacts", "notes": None, "tasks": "tasks"}
    for path in a.reuse:
        old = json.load(open(path, encoding="utf-8"))
        for kind in ("companies", "contacts"):
            for src_id, crm_id in old.get(kind, {}).items():
                if q(f"SELECT 1 FROM {table[kind]} WHERE id=? AND deleted_at IS NULL", crm_id).fetchone():
                    mapping[kind][src_id] = crm_id
                    reused[kind].add(src_id)
        for kind in ("notes", "tasks"):
            seen_before[kind].update(old.get(kind, {}))
    filled = {"fields": 0, "builtin": 0}

    # ── пользователи ──
    if a.users:
        for u in json.load(open(a.users, encoding="utf-8")):
            row = q("SELECT id FROM users WHERE email=?", u["email"].lower()).fetchone()
            if row:
                uid = row[0]
            else:
                uid, warn = insert_user(q, u, hash_password(u["password"]), a.member_role)
                if warn:
                    print("Внимание:", warn, file=sys.stderr)
            if u.get("src_id"):
                mapping["users"][str(u["src_id"])] = uid
    user = lambda src_id: mapping["users"].get(str(src_id)) if src_id else None
    owner = None
    if a.owner:
        row = q("SELECT id FROM users WHERE email=?", a.owner.lower()).fetchone()
        if not row:
            raise SystemExit(f"Сотрудника {a.owner} нет в today CRM — сначала заведите учётку")
        owner = row[0]
    # ответственный сделки и задачи: --owner, иначе сопоставленный; контакт и компания — сопоставленный, иначе --owner
    deal_owner = lambda src_id: owner or user(src_id)
    holder = lambda src_id: user(src_id) or owner

    # ── воронка и этапы ──
    pipeline_name = (a.name or pipeline["name"]).strip()
    if q("SELECT 1 FROM pipelines WHERE name=?", pipeline_name).fetchone():
        raise SystemExit(f"Воронка «{pipeline_name}» уже есть в базе — второй раз не загружаю")
    order = q("SELECT COALESCE(MAX(sort_order),-1)+1 FROM pipelines").fetchone()[0] if a.reuse else 0
    pid = q("INSERT INTO pipelines (name,sort_order,archived_at) VALUES (?,?,?)", pipeline_name, order,
            time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()) if a.archive else None).lastrowid
    for s in sorted(pipeline["_embedded"]["statuses"], key=lambda s: s.get("sort", 0)):
        if s.get("type") == 1:
            continue
        kind = "won" if s["id"] == 142 else "lost" if s["id"] == 143 or s["name"].lower() in LOST_NAMES else "active"
        mapping["stages"][str(s["id"])] = q("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)",
                                            pid, s["name"], s.get("color") or "#dce7fb", s.get("sort", 0), kind).lastrowid
    stage_name = {int(k): q("SELECT name FROM stages WHERE id=?", v).fetchone()[0] for k, v in mapping["stages"].items()}
    # стартовая воронка свежей базы не нужна, если в ней нет сделок
    for (old,) in q("SELECT id FROM pipelines WHERE id<>? AND name='Воронка — новые лиды'", pid).fetchall():
        if not q("SELECT 1 FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?", old).fetchone():
            q("DELETE FROM pipelines WHERE id=?", old)
    if not a.reuse:
        q("UPDATE pipelines SET sort_order=sort_order+1 WHERE id<>?", pid)

    field_types = {}
    for ent, fields in cf.items():
        seen = {name.lower() for (name,) in q("SELECT name FROM custom_fields WHERE entity_type=?", ENTITY[ent]).fetchall()}
        for i, f in enumerate(sorted(fields, key=lambda f: f.get("sort") or 0)):
            if f["type"] == TRACKING or (f.get("code") or "") in BUILTIN.get(ent, {}):
                continue
            ftype = TYPE_MAP.get(f["type"], "text")
            options = [e["value"] for e in (f.get("enums") or [])] if ftype == "select" else []
            if f["type"] == "checkbox":
                options = ["да", "нет"]
            name = f["name"].strip()[:120]
            if name.lower() in seen:
                existing = q("SELECT id FROM custom_fields WHERE entity_type=? AND lower(name)=lower(?)", ENTITY[ent], name).fetchone()
                mapping["fields"][str(f["id"])] = existing[0]
                field_types[f["id"]] = ftype
                continue
            seen.add(name.lower())
            mapping["fields"][str(f["id"])] = q("INSERT INTO custom_fields (entity_type,name,field_type,options_json,sort_order) VALUES (?,?,?,?,?)",
                                                 ENTITY[ent], name, ftype, json.dumps(options, ensure_ascii=False), i).lastrowid
            field_types[f["id"]] = ftype

    def custom(entity_id, item, fill_only=False):
        builtin = {}
        for f in item.get("custom_fields_values") or []:
            code = f.get("field_code") or ""
            ftype = field_types.get(f["field_id"])
            if f["field_id"] in field_types:
                value = field_value(f, ftype)
                if value and fill_only:
                    filled["fields"] += q("""INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)
                        ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value WHERE trim(custom_field_values.value)=''""",
                                          mapping["fields"][str(f["field_id"])], entity_id, value[:2000]).rowcount
                elif value:
                    q("INSERT OR REPLACE INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)", mapping["fields"][str(f["field_id"])], entity_id, value[:2000])
            elif code:
                builtin[code] = field_value(f, "text")
        return builtin

    tags = lambda item: ",".join(t["name"] for t in item.get("_embedded", {}).get("tags", []))[:1000]

    # ── компании ──
    def fill(tbl, row_id, values):
        for col, v in values.items():
            if v:
                filled["builtin"] += q(f"UPDATE {tbl} SET {col}=? WHERE id=? AND trim({col})=''", v, row_id).rowcount

    for c in companies:
        if str(c["id"]) in reused["companies"]:
            cid = mapping["companies"][str(c["id"])]
            b = custom(cid, c, fill_only=True)
            fill("companies", cid, {"phone": b.get("PHONE", "")[:255], "email": b.get("EMAIL", "")[:255], "website": b.get("WEB", "")[:255], "address": b.get("ADDRESS", "")[:1000]})
            continue
        cid = q("INSERT INTO companies (name,owner_id,tags,created_at) VALUES (?,?,?,?)", (c.get("name") or "Без названия")[:255],
                holder(c.get("responsible_user_id")), tags(c), ts(c.get("created_at"))).lastrowid
        mapping["companies"][str(c["id"])] = cid
        b = custom(cid, c)
        q("UPDATE companies SET phone=?,email=?,website=?,address=? WHERE id=?", b.get("PHONE", "")[:255], b.get("EMAIL", "")[:255],
          b.get("WEB", "")[:255], b.get("ADDRESS", "")[:1000], cid)
    company = lambda src_id: mapping["companies"].get(str(src_id))

    # ── контакты ──
    if not any(col[1] == "work_phone" for col in q("PRAGMA table_info(contacts)").fetchall()):
        sys.exit("В базе нет contacts.work_phone: создайте базу схемой свежей версии today CRM.")
    field_names = {f["id"]: f["name"] for f in cf.get("contacts", [])}
    # звонки из ОМА — прошлая переписка, уже прочитана (seen_at = created_at); старая база колонки не знает
    comm_seen = any(col[1] == "seen_at" for col in q("PRAGMA table_info(deal_communications)").fetchall())
    mail = lambda v: re.sub(r"\s+", "", v or "").lower()[:254]
    phone_stats = {"masked": 0, "extra": 0, "from_text": 0}

    def extra_note(cid, ph):
        if ph.extra:
            phone_stats["extra"] += 1
            q("UPDATE contacts SET notes=trim(notes || char(10) || ?) WHERE id=?", "Ещё телефоны из прежней CRM: " + ", ".join(ph.extra), cid)

    for c in contacts:
        comps = c.get("_embedded", {}).get("companies", [])
        ph = contact_phones(c, field_names)
        if str(c["id"]) in reused["contacts"]:
            cid = mapping["contacts"][str(c["id"])]
            b = custom(cid, c, fill_only=True)
            fill("contacts", cid, {"phone": ph.phone[:80], "work_phone": ph.work[:80], "email": mail(b.get("EMAIL", "")), "position": b.get("POSITION", "")[:255]})
            continue
        cid = q("INSERT INTO contacts (name,company_id,owner_id,tags,created_at) VALUES (?,?,?,?,?)", (c.get("name") or "Без имени")[:255],
                company(comps[0]["id"]) if comps else None, holder(c.get("responsible_user_id")), tags(c), ts(c.get("created_at"))).lastrowid
        mapping["contacts"][str(c["id"])] = cid
        b = custom(cid, c)
        q("UPDATE contacts SET phone=?,work_phone=?,email=?,position=? WHERE id=?", ph.phone[:80], ph.work[:80], mail(b.get("EMAIL", "")),
          b.get("POSITION", "")[:255], cid)
        phone_stats["masked"] += bool(ph.phone or ph.work)
        extra_note(cid, ph)
    contact = lambda src_id: mapping["contacts"].get(str(src_id))

    # ── сделки ──
    deal_contact = {}  # сделка → основной контакт: номера из примечаний сделки достаются ему
    first_stage = min(mapping["stages"].values())
    for l in leads:
        emb = l.get("_embedded", {})
        cs = emb.get("contacts", [])
        main = next((c for c in cs if c.get("is_main")), cs[0] if cs else None)
        comps = emb.get("companies", [])
        stage = mapping["stages"].get(str(l["status_id"]), first_stage)
        did = q("INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,tags,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (l.get("name") or f"Сделка {l['id']}")[:255], stage, company(comps[0]["id"]) if comps else None, contact(main["id"]) if main else None,
                deal_owner(l.get("responsible_user_id")), int(l.get("price") or 0), tags(l), ts(l.get("created_at")), ts(l.get("updated_at"))).lastrowid
        mapping["deals"][str(l["id"])] = did
        if main and contact(main["id"]):
            deal_contact[did] = contact(main["id"])
        for c in cs:
            if contact(c["id"]):
                q("INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id,created_at) VALUES (?,?,?)", did, contact(c["id"]), ts(l.get("created_at")))
        custom(did, l)
        q("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,?,CURRENT_TIMESTAMP)", did, None, f"Перенесено из прежней CRM, сделка #{l['id']}")

    by_lead = {}
    for e in events:
        by_lead.setdefault(e["entity_id"], []).append(e)
    status_of = lambda v: (v or [{}])[0].get("lead_status") or {}

    def ordered(items):
        # (следующий перевод начинается с этапа, где закончился предыдущий)
        rest = sorted(items, key=lambda e: (e["created_at"], e["type"] != "lead_added"))
        out, last = [], None
        while rest:
            now = rest[0]["created_at"]
            same = [e for e in rest if e["created_at"] == now]
            pick = next((e for e in same if e["type"] == "lead_added"), None) \
                or next((e for e in same if last is not None and status_of(e.get("value_before")).get("id") == last), None) \
                or next((e for e in same if not any(status_of(o.get("value_after")).get("id") == status_of(e.get("value_before")).get("id") for o in same if o is not e)), same[0])
            rest.remove(pick)
            out.append(pick)
            if pick["type"] != "lead_added":
                last = status_of(pick.get("value_after")).get("id")
        return out
    for l in leads:
        did = mapping["deals"][str(l["id"])]
        q("DELETE FROM deal_stage_history WHERE deal_id=?", did)
        rows, prev = [], None
        for e in ordered(by_lead.get(l["id"], [])):
            after, before = status_of(e.get("value_after")), status_of(e.get("value_before"))
            to_stage = mapping["stages"].get(str(after.get("id"))) if after.get("pipeline_id") == pipeline["id"] else None
            if to_stage is None:
                continue
            from_stage = mapping["stages"].get(str(before.get("id"))) if before.get("pipeline_id") == pipeline["id"] else None
            if e["type"] == "lead_added" or prev is None and from_stage is None:
                if prev is None:
                    rows.append((None, to_stage, e["created_at"], e.get("created_by")))
                    prev = to_stage
                continue
            if prev is None:  # пришла из этапа этой воронки, а события «создана» нет
                rows.append((None, from_stage, l.get("created_at"), None))
                prev = from_stage
            if to_stage != prev:
                rows.append((prev, to_stage, e["created_at"], e.get("created_by")))
                prev = to_stage
        current = mapping["stages"].get(str(l["status_id"]), first_stage)
        if not rows:
            rows.append((None, current, l.get("created_at"), None))
            prev = current
        if prev != current:
            rows.append((prev, current, l.get("updated_at"), None))
        for frm, to, at, by in rows:
            q("""INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,from_stage_name,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at)
                 SELECT ?, fs.pipeline_id, fs.id, fs.name, ts.pipeline_id, ts.id, ts.name, ?, ? FROM stages ts LEFT JOIN stages fs ON fs.id=? WHERE ts.id=?""",
              did, user(by), ts(at), frm, to)

    # ── примечания, звонки, вложения ──
    note_texts = {}  # контакт → тексты примечаний (его и его сделок), где менеджеры писали телефоны
    files_dir = os.path.join(a.export, "files")
    conv_path = os.path.join(a.export, "files_converted.json")
    converted = json.load(open(conv_path, encoding="utf-8")) if os.path.exists(conv_path) else {}
    closed_leads = {str(l["id"]) for l in leads if l.get("status_id") in (142, 143)}
    for ent, items in notes.items():
        for n in items:
            if str(n["id"]) in seen_before["notes"]:
                continue
            target = {"leads": mapping["deals"], "contacts": mapping["contacts"], "companies": mapping["companies"]}[ent].get(str(n["entity_id"]))
            if not target:
                continue
            p, t, at, by = n.get("params") or {}, n["note_type"], ts(n.get("created_at")), user(n.get("created_by"))
            if t == "attachment":
                if a.no_files or (a.open_files_only and ent == "leads" and str(n["entity_id"]) in closed_leads):
                    continue
                src = os.path.join(files_dir, str(n["id"]))
                if not os.path.exists(src):
                    continue
                stored = secrets.token_hex(24)
                shutil.copyfile(src, os.path.join(a.uploads, stored))
                os.chmod(os.path.join(a.uploads, stored), 0o600)
                name = (converted.get(str(n["id"])) or p.get("original_name") or p.get("file_name") or f"file-{n['id']}")[:255]
                mapping["notes"][str(n["id"])] = q("INSERT INTO attachments (entity_type,entity_id,user_id,filename,mime_type,byte_size,stored_name,created_at) VALUES (?,?,?,?,?,?,?,?)",
                                                    ENTITY[ent], target, by, name, mimetypes.guess_type(name)[0] or "application/octet-stream", os.path.getsize(src), stored, at).lastrowid
            elif t in ("call_in", "call_out") and ent == "leads":
                body = p.get("text") or f"Звонок, {p.get('duration') or 0} с"
                call = (target, by, "call", "incoming" if t == "call_in" else "outgoing", body[:10000], at)
                mapping["notes"][str(n["id"])] = (
                    q("INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at,seen_at) VALUES (?,?,?,?,?,?,?)", *call, at)
                    if comm_seen else
                    q("INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at) VALUES (?,?,?,?,?,?)", *call)
                ).lastrowid
            else:
                text = p.get("text") or p.get("service") or json.dumps(p, ensure_ascii=False)
                if not str(text).strip():
                    continue
                owner_contact = target if ent == "contacts" else deal_contact.get(target) if ent == "leads" else None
                if owner_contact and (p.get("text") or "").strip():
                    note_texts.setdefault(owner_contact, []).append(p["text"])
                if ent == "leads":
                    mapping["notes"][str(n["id"])] = q("INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,?,?)", target, by, str(text)[:10000], at).lastrowid
                else:
                    mapping["notes"][str(n["id"])] = q("INSERT INTO entity_notes (entity_type,entity_id,user_id,body,created_at) VALUES (?,?,?,?,?)",
                                                        ENTITY[ent], target, by, str(text)[:10000], at).lastrowid

    # номера из примечаний — только в пустые «Мобильный» и «Рабочий»
    for cid, texts in note_texts.items():
        row = q("SELECT phone,work_phone FROM contacts WHERE id=?", cid).fetchone()
        if not row:
            continue
        ph = Phones(row[0], row[1])
        for text in texts:
            ph.add_text(text)
        if (ph.phone, ph.work) != tuple(row):
            phone_stats["from_text"] += 1
            q("UPDATE contacts SET phone=?,work_phone=? WHERE id=?", ph.phone[:80], ph.work[:80], cid)

    # ── задачи ──
    type_names = {t["id"]: t["name"] or "Связаться" for t in account.get("task_types", [])}
    for t in tasks:
        if str(t["id"]) in seen_before["tasks"]:
            continue
        col = {"leads": "deal_id", "contacts": "contact_id", "companies": "company_id"}.get(t.get("entity_type"))
        target = {"leads": mapping["deals"], "contacts": mapping["contacts"], "companies": mapping["companies"]}.get(t.get("entity_type"), {}).get(str(t.get("entity_id")))
        if not col or not target:
            continue
        till = t.get("complete_till")
        all_day = 1 if till and (int(till) + 3 * 3600) % 86400 == 86399 else 0
        done = t.get("is_completed")
        result = (t.get("result") or {}).get("text") if isinstance(t.get("result"), dict) else ""
        mapping["tasks"][str(t["id"])] = q(f"INSERT INTO tasks (title,task_type,due_at,completed_at,completion_result,{col},owner_id,created_at,duration_minutes,all_day,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                                            (t.get("text") or "Задача")[:500], type_names.get(t.get("task_type_id"), "Связаться"), iso(till),
                                            ts(t.get("updated_at")) if done else None, (result or "")[:2000], target, deal_owner(t.get("responsible_user_id")),
                                            ts(t.get("created_at")), 0 if all_day else int((t.get("duration") or 0) // 60), all_day, user(t.get("created_by"))).lastrowid

    db.commit()
    json.dump(mapping, open(os.path.join(a.export, "map.json"), "w"), indent=1)
    print(json.dumps({k: len(v) for k, v in mapping.items()}, ensure_ascii=False))
    print(json.dumps({"контактов с телефоном": phone_stats["masked"], "лишние номера — в примечании контакта": phone_stats["extra"],
                      "номера из примечаний": phone_stats["from_text"]}, ensure_ascii=False))
    if a.reuse:
        print(json.dumps({"взяты готовые контакты": len(reused["contacts"]), "взяты готовые компании": len(reused["companies"]),
                          "дописано пустых своих полей": filled["fields"], "дописано пустых телефонов, почт и т. п.": filled["builtin"],
                          "пропущено уже перенесённых примечаний": sum(1 for k in notes for n in notes[k] if str(n["id"]) in seen_before["notes"]),
                          "пропущено уже перенесённых задач": sum(1 for t in tasks if str(t["id"]) in seen_before["tasks"])}, ensure_ascii=False))


if __name__ == "__main__":
    main()
