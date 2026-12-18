#!/usr/bin/env python3
"""Выгрузка воронки из прежней CRM (её API v4) для переноса в today CRM. Только чтение.

  export SOURCE_CRM_URL=https://<поддомен>.amocrm.ru SOURCE_CRM_TOKEN=<долгосрочный токен интеграции>
  python3 -I tools/import/amo_export.py <pipeline_id> [папка]      (по умолчанию data/src-<id>-<дата>/ в корне проекта, в git не идёт)

Кладёт JSON: users, pipeline, custom_fields (сделки, контакты, компании — все свои поля аккаунта),
leads (с контактами), contacts, companies, notes (сделок, контактов, компаний), tasks, events (смены этапов
и попадание в воронку), files/ (вложения из примечаний). Данные с персональными данными, в git не идут.
"""
import datetime
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

TOKEN = os.environ["SOURCE_CRM_TOKEN"]
BASE = os.environ["SOURCE_CRM_URL"].rstrip("/")


def get(path, params=None, base=BASE, raw=False):
    url = (path if path.startswith("http") else base + path) + ("?" + urllib.parse.urlencode(params, doseq=True) if params else "")
    for attempt in range(6):
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + TOKEN})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                if r.status == 204:
                    return None
                body = r.read()
                return body if raw else json.loads(body or b"null")
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(2 + attempt * 2)
                continue
            raise RuntimeError(f"прежняя CRM {e.code} на {path}: {e.read()[:200]!r}") from None
    raise RuntimeError(f"прежняя CRM не отвечает: {path}")


def walk(path, key, params=None, limit=250):
    page = 1
    while True:
        data = get(path, dict(params or {}, page=page, limit=limit))
        if not data:
            return
        yield from data.get("_embedded", {}).get(key, [])
        if "next" not in data.get("_links", {}):
            return
        page += 1
        time.sleep(0.15)


def chunks(items, n):
    items = list(items)
    for i in range(0, len(items), n):
        yield items[i:i + n]


def main():
    pid = int(sys.argv[1])
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "data", f"src-{pid}-{datetime.date.today():%Y-%m-%d}")
    os.makedirs(os.path.join(out, "files"), mode=0o700, exist_ok=True)
    save = lambda name, data: json.dump(data, open(os.path.join(out, name + ".json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    account = get("/api/v4/account", {"with": "task_types,drive_url"})
    save("account", {"task_types": account.get("_embedded", {}).get("task_types", []), "drive_url": account.get("drive_url")})
    save("users", list(walk("/api/v4/users", "users")))
    save("pipeline", get(f"/api/v4/leads/pipelines/{pid}"))
    save("custom_fields", {ent: list(walk(f"/api/v4/{ent}/custom_fields", "custom_fields")) for ent in ("leads", "contacts", "companies")})

    leads = list(walk("/api/v4/leads", "leads", {"filter[pipeline_id]": pid, "with": "contacts"}))
    save("leads", leads)
    lead_ids = [l["id"] for l in leads]
    contact_ids = sorted({c["id"] for l in leads for c in l.get("_embedded", {}).get("contacts", [])})
    company_ids = sorted({c["id"] for l in leads for c in l.get("_embedded", {}).get("companies", [])})
    contacts = [c for ch in chunks(contact_ids, 200) for c in walk("/api/v4/contacts", "contacts", {"filter[id][]": ch})]
    company_ids = sorted(set(company_ids) | {c["id"] for x in contacts for c in x.get("_embedded", {}).get("companies", [])})
    companies = [c for ch in chunks(company_ids, 200) for c in walk("/api/v4/companies", "companies", {"filter[id][]": ch})]
    save("contacts", contacts)
    save("companies", companies)

    notes = {"leads": [], "contacts": [], "companies": []}
    for ent, ids in (("leads", lead_ids), ("contacts", contact_ids), ("companies", company_ids)):
        for ch in chunks(ids, 50):
            notes[ent] += list(walk(f"/api/v4/{ent}/notes", "notes", {"filter[entity_id][]": ch}))
    save("notes", notes)

    tasks = []
    for ent, ids in (("leads", lead_ids), ("contacts", contact_ids), ("companies", company_ids)):
        for ch in chunks(ids, 50):
            tasks += list(walk("/api/v4/tasks", "tasks", {"filter[entity_type]": ent, "filter[entity_id][]": ch}))
    save("tasks", tasks)

    events = []
    for ch in chunks(lead_ids, 10):
        for etype in ("lead_status_changed", "lead_added"):
            events += list(walk("/api/v4/events", "events", {"filter[type]": etype, "filter[entity]": "lead", "filter[entity_id][]": ch}, limit=100))
    save("events", events)

    drive = account.get("drive_url")
    got, failed = 0, []
    for ent in notes:
        for n in notes[ent]:
            if n.get("note_type") != "attachment":
                continue
            p = n.get("params") or {}
            uuid, version = p.get("file_uuid"), p.get("version_uuid")
            target = os.path.join(out, "files", f"{n['id']}")
            if os.path.exists(target):
                got += 1
                continue
            try:
                info = get(f"{drive}/v1.0/files/{uuid}")
                links = info.get("_links", {})
                href = (links.get("download_version") or links.get("download") or {}).get("href")
                if not href:
                    raise RuntimeError("нет ссылки на скачивание")
                with urllib.request.urlopen(href, timeout=120) as response:
                    body = response.read()
                with open(target, "wb") as f:
                    f.write(body)
                got += 1
            except Exception as error:  # файл мог уйти в корзину при чистке места
                failed.append({"note_id": n["id"], "name": p.get("original_name"), "error": str(error)[:120]})
    save("files_failed", failed)

    summary = {"pipeline_id": pid, "exported_at": datetime.datetime.now().isoformat(timespec="seconds"), "leads": len(leads),
               "contacts": len(contacts), "companies": len(companies), "notes": {k: len(v) for k, v in notes.items()},
               "tasks": len(tasks), "events": len(events), "files": got, "files_failed": len(failed),
               "custom_fields": {k: len(v) for k, v in json.load(open(os.path.join(out, "custom_fields.json"))).items()}}
    save("summary", summary)
    print(json.dumps(summary, ensure_ascii=False))
    print(os.path.abspath(out))


if __name__ == "__main__":
    main()
