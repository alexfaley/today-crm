"""Общее для загрузчиков из таблицы (sheet_new_deals.py, sheet_update_deals.py): база today CRM, строки таблицы,
этапы, теги, поля контакта.

Загрузчики пишут прямо в базу SQLite, как это делает сервер, поэтому повторяют его правила:
- триггеры базы ждут от сервера функции crm_actor() (кто правит) и crm_quiet() (писать ли историю полей);
- смена этапа идёт в историю этапов триггером и строкой «Этап изменён: …» в ленте сделки;
- новый этап встаёт на место, как POST /api/stages с position: остальные сдвигаются;
- теги сделки — одна строка через запятую, без повторов без учёта регистра;
- телефоны — по маске +7 (___) ___-__-__ (phones.py), почта — строчными;
- контакт или компанию с занятым телефоном, почтой, ИНН, сайтом база не пишет (триггеры, функции — dup_keys.py).
Поисковый индекс CRM подхватит новые и изменённые записи сам (триггеры search_dirty).
"""
import csv
import json
import os
import re
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dup_keys import register_duplicate_functions  # noqa: E402
from phones import format_phone, is_mobile  # noqa: E402

EMPTY = {"", "-", "—", "–", "нет", "не нашла", "не нашли", "n/a"}


def clean(value):
    # апостроф перед номером или ником — метка «текст» таблицы (так выгружает amoCRM: '+79031041575, '@nick)
    v = re.sub(r"\s+", " ", str(value or "").replace(" ", " ")).strip()
    return re.sub(r"^'(?=[+\d@(])", "", v)


def is_empty(value, extra=()):
    v = clean(value).lower()
    return v in EMPTY or v in {x.lower() for x in extra}


def read_rows(path):
    """CSV (первая строка — заголовки) или JSON-список объектов → список словарей «колонка → значение»."""
    if path.endswith(".json"):
        rows = json.load(open(path, encoding="utf-8"))
        return [{clean(k): ("" if v is None else str(v)) for k, v in r.items()} for r in rows]
    with open(path, encoding="utf-8-sig", newline="") as f:
        return [{clean(k): (v or "") for k, v in r.items() if k is not None} for r in csv.DictReader(f)]


def cell(row, column):
    if column not in row:
        raise SystemExit(f"В таблице нет колонки «{column}». Есть: {', '.join(row)}")
    return clean(row[column])


def render(template, row):
    """«{Компания} — {Имя}» → значения колонок строки; пустые части и лишние тире убираются."""
    text = re.sub(r"\{([^}]+)\}", lambda m: cell(row, m.group(1)), template)
    return clean(re.sub(r"^\s*[—–-]\s*|\s*[—–-]\s*$", "", text))


class Crm:
    def __init__(self, path, actor_email=None, quiet=False):
        self.db = sqlite3.connect(path, timeout=30)  # CRM пишет в ту же базу: подождать, а не падать
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        self.actor = None
        if actor_email:
            row = self.one("SELECT id FROM users WHERE lower(email)=lower(?)", actor_email)
            if not row:
                raise SystemExit(f"Сотрудника {actor_email} нет в CRM: правки идут от его имени")
            self.actor = row["id"]
        self.db.create_function("crm_actor", 0, lambda: self.actor)
        self.db.create_function("crm_quiet", 0, lambda: 1 if quiet else 0)
        register_duplicate_functions(self.db)  # триггеры защиты от дублей (server/duplicate-guard.js)

    def q(self, sql, *params):
        return self.db.execute(sql, params)

    def one(self, sql, *params):
        return self.db.execute(sql, params).fetchone()

    def begin(self):
        self.db.execute("BEGIN IMMEDIATE")

    def finish(self, apply):
        if apply:
            self.db.commit()
        else:
            self.db.rollback()

    # ── сотрудники, воронки, этапы ──
    def user(self, email):
        row = self.one("SELECT id FROM users WHERE lower(email)=lower(?)", email)
        if not row:
            raise SystemExit(f"Сотрудника {email} нет в CRM")
        return row["id"]

    def pipeline(self, name):
        row = self.one("SELECT id FROM pipelines WHERE lower(name)=lower(?)", clean(name))
        if not row:
            names = ", ".join(r["name"] for r in self.q("SELECT name FROM pipelines ORDER BY sort_order"))
            raise SystemExit(f"Воронки «{name}» нет. Есть: {names}")
        return row["id"]

    def stage(self, pipeline_id, name):
        row = self.one("SELECT id FROM stages WHERE pipeline_id=? AND lower(name)=lower(?)", pipeline_id, clean(name))
        return row["id"] if row else None

    def add_stage_after(self, pipeline_id, name, after, color=None):
        """Новый рабочий этап сразу после этапа after (как POST /api/stages с position)."""
        anchor = self.one("SELECT sort_order,color FROM stages WHERE pipeline_id=? AND lower(name)=lower(?)",
                          pipeline_id, clean(after))
        if not anchor:
            raise SystemExit(f"В воронке {pipeline_id} нет этапа «{after}», после которого ставить «{name}»")
        order = anchor["sort_order"] + 1
        self.q("UPDATE stages SET sort_order=sort_order+1 WHERE pipeline_id=? AND sort_order>=?", pipeline_id, order)
        return self.q("INSERT INTO stages (pipeline_id,name,color,sort_order) VALUES (?,?,?,?)",
                      pipeline_id, clean(name), color or anchor["color"] or "#cbd9ee", order).lastrowid

    def stage_color(self, name):
        """Цвет этапа с таким же названием в другой воронке — новый этап выглядит так же."""
        row = self.one("SELECT color FROM stages WHERE lower(name)=lower(?) ORDER BY id LIMIT 1", clean(name))
        return row["color"] if row else None

    # ── сделки ──
    def move(self, deal_id, stage_id):
        """Сделка на другой этап: история этапов (триггер) и строка в ленте, как при переносе в интерфейсе."""
        self.q("UPDATE deals SET stage_id=?,loss_reason='',updated_at=CURRENT_TIMESTAMP WHERE id=?", stage_id, deal_id)
        name = self.one("SELECT name FROM stages WHERE id=?", stage_id)["name"]
        self.q("INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)", deal_id, self.actor, f"Этап изменён: {name}")

    def add_tags(self, deal_id, tags):
        """Дописать теги сделки; True, если что-то добавилось."""
        old = self.one("SELECT tags FROM deals WHERE id=?", deal_id)["tags"]
        merged = merge_tags(old, tags)
        if merged == merge_tags(old, []):
            return False
        self.q("UPDATE deals SET tags=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", merged, deal_id)
        return True

    # ── свои поля ──
    def field(self, entity, name):
        row = self.one("SELECT id,field_type FROM custom_fields WHERE entity_type=? AND lower(name)=lower(?)", entity, clean(name))
        if not row:
            names = ", ".join(r["name"] for r in self.q("SELECT name FROM custom_fields WHERE entity_type=?", entity))
            raise SystemExit(f"Своего поля «{name}» у {entity} нет. Есть: {names}")
        return row["id"], row["field_type"]

    def field_value(self, field_id, entity_id):
        row = self.one("SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?", field_id, entity_id)
        return clean(row["value"]) if row else ""

    def set_field(self, field_id, entity_id, value):
        self.q("INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) "
               "ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value", field_id, entity_id, value[:2000])

    # ── контакт: дописать только пустое ──
    def fill_contact(self, contact_id, values):
        """values: {"phone"|"work_phone"|"email"|"position"|"field:<имя поля>": значение}. Заполняет только пустые
        поля, уже заполненное не трогает. Возвращает (что дописано, сколько полей уже было заполнено)."""
        filled, kept = [], 0
        row = self.one("SELECT phone,work_phone,email,position FROM contacts WHERE id=?", contact_id)
        for key, raw in values.items():
            value = clean(raw)
            if is_empty(value):
                continue
            if key.startswith("field:"):
                fid, ftype = self.field("contact", key[6:])
                value = normalize(value, ftype, key[6:])
                if not value:
                    continue
                if self.field_value(fid, contact_id):
                    kept += 1
                    continue
                self.set_field(fid, contact_id, value)
                filled.append(key[6:])
                continue
            if key in ("phone", "work_phone"):
                value = format_phone(value)
                if key == "phone" and value.startswith("+7 (") and not is_mobile(value):
                    key = "work_phone"  # городской номер — в «Рабочий», как в CRM
            elif key == "email":
                value = clean_email(value)
            elif key != "position":
                raise SystemExit(f"Неизвестное поле контакта «{key}»: phone, work_phone, email, position или field:<имя>")
            if not value:
                continue
            if clean(row[key]):
                kept += 1
                continue
            self.q(f"UPDATE contacts SET {key}=? WHERE id=?", value[:255], contact_id)
            filled.append({"phone": "телефон", "work_phone": "рабочий телефон", "email": "почта", "position": "должность"}[key])
        return filled, kept

    def contacts_by_field(self, field_id):
        """{ключ значения своего поля: [id контактов]} — для поиска того же человека по Telegram и т. п."""
        out = {}
        for r in self.q("SELECT v.entity_id,v.value FROM custom_field_values v JOIN contacts c ON c.id=v.entity_id "
                        "AND c.deleted_at IS NULL WHERE v.field_id=?", field_id):
            key = match_key(r["value"])
            if key:
                out.setdefault(key, []).append(r["entity_id"])
        return out

    def contact_log(self, contact_id, text):
        self.q("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('contact',?,?,?)",
               contact_id, self.actor, text)


def match_key(value):
    """Ключ для поиска того же человека: ник Telegram без https://t.me/ и @, строчными; остальное — без пробелов."""
    v = re.sub(r"\s+", "", clean(value)).lower()
    return re.sub(r"^(https?://)?(www\.)?(t\.me/|telegram\.me/)?@?", "", v).rstrip("/")


def merge_tags(old, new):
    out = []
    for tag in list(str(old or "").split(",")) + list(new):
        tag = clean(tag)
        if tag and tag.lower() not in (t.lower() for t in out):
            out.append(tag)
    return ", ".join(out)[:1000]


def clean_email(value):
    v = clean(value).lower().replace(" ", "")
    return v if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", v) else ""


def normalize(value, field_type, name=""):
    """Значение своего поля: дата ДД.ММ.ГГГГ → ГГГГ-ММ-ДД, ссылка на Telegram без пробелов."""
    if field_type == "date":
        m = re.fullmatch(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", value)
        if m:
            return f"{m.group(3)}-{int(m.group(2)):02d}-{int(m.group(1)):02d}"
        return value if re.fullmatch(r"\d{4}(-\d{2}-\d{2})?", value) else ""
    if re.search(r"t\.me/|^@", value) or name.lower() in ("tg", "telegram", "телеграм", "тг"):
        return re.sub(r"\s+", "", value)
    return value
