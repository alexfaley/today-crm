"""Проверка загрузчиков из таблицы на настоящей схеме today CRM: python3 tools/import/test_sheet.py

Базу создаёт сам сервер (server/db.js createDb). Загрузчики запускаются как из командной строки.
"""
import csv
import json
import os
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = (os.environ.get("TODAY_CRM_DIR") or os.environ.get("OPENCRM_DIR")) or os.path.dirname(os.path.dirname(HERE))
ACTOR = "import@example.test"


def make_db(tmp):
    path = os.path.join(tmp, "crm.db")
    js = f"import('{ROOT}/server/db.js').then(m => m.createDb({path!r}).close())"
    subprocess.run(["node", "-e", js], check=True, cwd=ROOT, capture_output=True)
    db = sqlite3.connect(path)
    role = db.execute("SELECT id FROM roles WHERE kind='owner'").fetchone()[0]
    db.execute("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Импорт',?,'h',?)", (ACTOR, role))
    for entity, name, ftype in (("contact", "tg", "text"), ("contact", "день рождения", "date"),
                                ("company", "ИНН", "text"), ("deal", "Группа", "select")):
        db.execute("INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES (?,?,?,'[]')", (entity, name, ftype))
    pid = db.execute("INSERT INTO pipelines (name,sort_order) VALUES ('Образец',5)").lastrowid
    for i, (name, kind) in enumerate((("База", "active"), ("Найти тг", "active"), ("Пишем", "active"),
                                      ("Успешно реализовано", "won"), ("Закрыто и не реализовано", "lost"))):
        db.execute("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)", (pid, name, "#abcdef", i, kind))
    db.commit()
    db.close()
    return path


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


def run(script, conf, rows, db, apply=True, ok=True):
    args = [sys.executable, "-I", os.path.join(HERE, script), conf, rows, db] + (["--apply"] if apply else [])
    r = subprocess.run(args, capture_output=True, text=True)
    if ok:
        assert r.returncode == 0, r.stderr
        return json.loads(r.stdout)
    assert r.returncode != 0, r.stdout
    return r.stderr


def main():
    with tempfile.TemporaryDirectory() as tmp:
        db_path = make_db(tmp)
        q = lambda sql, *p: sqlite3.connect(db_path).execute(sql, p)  # noqa: E731

        # ── новые сделки ──
        rows = os.path.join(tmp, "new.csv")
        write_csv(rows, [
            {"Компания": "Ромашка", "ИНН": "7701234567", "Имя": "Анна Петрова", "ТГ": "@anna_p", "Телефон": "89161234567",
             "Статус": "", "Группа": "Север", "Заметка": "просила перезвонить"},
            {"Компания": "Ромашка", "ИНН": "7701234567", "Имя": "Иван Сидоров", "ТГ": "не нашла", "Телефон": "",
             "Статус": "отказ", "Группа": "Север", "Заметка": ""},
            {"Компания": "Лютик", "ИНН": "-", "Имя": "Анна Петрова", "ТГ": "https://t.me/ anna_p", "Телефон": "",
             "Статус": "теплые", "Группа": "Юг", "Заметка": ""},
        ])
        conf = os.path.join(tmp, "new.json")
        json.dump({"pipeline": "Новая воронка", "stages_from": "Образец", "actor": ACTOR, "deal_name": "{Компания} — {Имя}",
                   "stage": {"column": "Статус", "map": {"отказ": "Закрыто и не реализовано", "теплые": "Пишем"}, "default": "База"},
                   "tags": ["таблица"], "company": {"name": "Компания", "inn": "ИНН", "inn_field": "ИНН"},
                   "contact": {"name": "Имя", "phone": "Телефон", "field:tg": "ТГ", "match_field": "tg"},
                   "deal_fields": {"Группа": "Группа"}, "note": ["Заметка"]}, open(conf, "w"), ensure_ascii=False)
        dry = run("sheet_new_deals.py", conf, rows, db_path, apply=False)
        assert dry["сделок"] == 3 and not dry["записано"], dry
        assert q("SELECT COUNT(*) FROM pipelines WHERE name='Новая воронка'").fetchone()[0] == 0, "без --apply база не меняется"
        plan = run("sheet_new_deals.py", conf, rows, db_path)
        assert plan["сделок"] == 3 and plan["компаний новых"] == 2 and plan["компаний найдено"] == 1, plan
        # Анна из «Лютика» — тот же человек по Telegram (пробелы в ссылке не мешают), Иван — без контактов, но с именем
        assert plan["контактов новых"] == 2 and plan["контактов найдено"] == 1, plan
        assert plan["по этапам"] == {"База": 1, "Закрыто и не реализовано": 1, "Пишем": 1}, plan
        pid = q("SELECT id FROM pipelines WHERE name='Новая воронка'").fetchone()[0]
        assert [r[0] for r in q("SELECT name FROM stages WHERE pipeline_id=? ORDER BY sort_order", pid)] == \
            ["База", "Найти тг", "Пишем", "Успешно реализовано", "Закрыто и не реализовано"]
        anna = q("SELECT c.phone FROM contacts c WHERE c.name='Анна Петрова'").fetchall()
        assert anna == [("+7 (916) 123-45-67",)], anna
        lost = q("SELECT d.loss_reason,d.tags FROM deals d WHERE d.name='Ромашка — Иван Сидоров'").fetchone()
        assert lost[0] and lost[1] == "таблица", lost
        assert q("SELECT body FROM notes").fetchall() == [("Заметка: просила перезвонить",)]
        assert json.loads(q("SELECT options_json FROM custom_fields WHERE name='Группа'").fetchone()[0]) == ["Север", "Юг"]
        again = run("sheet_new_deals.py", conf, rows, db_path)
        assert again["сделок"] == 0 and again["пропущено (уже есть)"] == 3, again

        # ── обновить сделки ──
        upd_rows = os.path.join(tmp, "upd.csv")
        write_csv(upd_rows, [
            {"Имя": "Анна Петрова", "ТГ": "@ANNA_P", "Почта": " Anna@Example.TEST ", "Телефон": "+7 916 000-00-00", "ДР": "05.03.1990"},
            {"Имя": "Кто-то другой", "ТГ": "@nobody", "Почта": "", "Телефон": "", "ДР": ""},
        ])
        upd = os.path.join(tmp, "upd.json")
        json.dump({"actor": ACTOR, "find": {"contact_field:tg": "ТГ", "pipelines": ["Новая воронка"]}, "check_name": "Имя",
                   "stage": "нашла тг", "create_stage_after": "Найти тг", "add_tags": ["up"],
                   "contact": {"fill": {"phone": "Телефон", "email": "Почта", "field:день рождения": "ДР"}}},
                  open(upd, "w"), ensure_ascii=False)
        plan = run("sheet_update_deals.py", upd, upd_rows, db_path)
        assert plan["сделок найдено"] == 2 and plan["переведено"] == 2 and plan["тег поставлен"] == 2, plan
        assert plan["строки без сделок"] == ["Кто-то другой"], plan
        # телефон у Анны уже был — не затирается; почта и день рождения дописаны
        assert plan["полей контакта дописано"] == 2 and plan["полей уже было"] == 1, plan
        stages = [r[0] for r in q("SELECT name FROM stages WHERE pipeline_id=? ORDER BY sort_order", pid)]
        assert stages[:4] == ["База", "Найти тг", "нашла тг", "Пишем"], stages
        c = q("SELECT phone,email FROM contacts WHERE name='Анна Петрова'").fetchone()
        assert c == ("+7 (916) 123-45-67", "anna@example.test"), c
        assert q("SELECT value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.name='день рождения'").fetchone()[0] == "1990-03-05"
        hist = q("SELECT h.to_stage_name,u.email FROM deal_stage_history h JOIN users u ON u.id=h.user_id WHERE h.to_stage_name='нашла тг'").fetchall()
        assert len(hist) == 2 and hist[0][1] == ACTOR, hist
        assert q("SELECT COUNT(*) FROM deal_field_history WHERE field='tags'").fetchone()[0] == 2
        assert q("SELECT tags FROM deals WHERE name='Лютик — Анна Петрова'").fetchone()[0] == "таблица, up"
        again = run("sheet_update_deals.py", upd, upd_rows, db_path)
        assert again["переведено"] == 0 and again["уже на этапе"] == 2 and again["тег поставлен"] == 0, again
        assert again["полей контакта дописано"] == 0, again

        # промах сопоставления останавливает загрузку, база не меняется
        before = q("SELECT COUNT(*) FROM activity").fetchone()[0]
        bad = os.path.join(tmp, "bad.csv")
        write_csv(bad, [{"Имя": "Совсем Чужой", "ТГ": "@anna_p", "Почта": "", "Телефон": "", "ДР": ""}])
        err = run("sheet_update_deals.py", upd, bad, db_path, ok=False)
        assert "не похожа" in err, err
        assert q("SELECT COUNT(*) FROM activity").fetchone()[0] == before
    print("ok")


if __name__ == "__main__":
    main()
