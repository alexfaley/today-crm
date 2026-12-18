"""Проверка tools/import/user_roles.py на схеме today CRM: python3 tools/import/test_user_roles.py

Базу создаёт сам сервер форка (server/db.js createDb), так проверяется настоящая схема ролей.
"""
import os
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from user_roles import insert_user, resolve_role  # noqa: E402

# форк today CRM; TODAY_CRM_DIR (прежнее OPENCRM_DIR) — другая рабочая копия форка (ветка в .worktrees)
ROOT = (os.environ.get("TODAY_CRM_DIR") or os.environ.get("OPENCRM_DIR")) or os.path.dirname(os.path.dirname(HERE))  # корень проекта
# прежние столбцы прав: есть у базы этапа 3, этап 4 «Гость» их удаляет
LEGACY_DEFS = {
    "role": "TEXT NOT NULL DEFAULT 'member'",
    "deal_access": "TEXT NOT NULL DEFAULT 'all'",
    "task_access": "TEXT NOT NULL DEFAULT 'all'",
    "contact_access": "TEXT NOT NULL DEFAULT 'all'",
    "company_access": "TEXT NOT NULL DEFAULT 'all'",
    "permissions_json": "TEXT NOT NULL DEFAULT '{}'",
}


def crm_db(path):
    js = f"import('{ROOT}/server/db.js').then(m => m.createDb({path!r}).close())"
    subprocess.run(["node", "-e", js], check=True, cwd=ROOT, capture_output=True)


def exits(fn):
    try:
        fn()
    except SystemExit as e:
        return str(e)
    raise AssertionError("ожидалась остановка загрузки")


def check(with_legacy):
    """База этапа 3 (with_legacy) или этапа 4 (прежних столбцов нет) — какая бы версия форка её ни создала."""
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "crm.db")
        crm_db(path)
        db = sqlite3.connect(path)
        db.execute("PRAGMA foreign_keys = ON")
        q = lambda sql, *args: db.execute(sql, args)  # noqa: E731
        present = {row[1] for row in q("PRAGMA table_info(users)").fetchall()}
        for column, definition in LEGACY_DEFS.items():
            if with_legacy and column not in present:
                q(f"ALTER TABLE users ADD COLUMN {column} {definition}")
            if not with_legacy and column in present:
                q(f"ALTER TABLE users DROP COLUMN {column}")
        columns = lambda: {row[1] for row in q("PRAGMA table_info(users)").fetchall()}  # noqa: E731
        owner_role = q("SELECT id FROM roles WHERE kind='owner'").fetchone()[0]

        # администратор → роль владельца, старые столбцы (если есть) — полный доступ
        uid, warn = insert_user(q, {"name": "Админ", "email": "Admin@Example.test", "role": "admin"}, "h")
        if with_legacy:
            row = q("SELECT role_id, role, deal_access, email FROM users WHERE id=?", uid).fetchone()
            assert row == (owner_role, "admin", "all", "admin@example.test"), row
        else:
            row = q("SELECT role_id, email FROM users WHERE id=?", uid).fetchone()
            assert row == (owner_role, "admin@example.test"), row
        assert warn is None

        # «Сотрудник» ещё нет (свежая база) → остановка со списком ролей
        msg = exits(lambda: resolve_role(q, {"email": "m@example.test"}))
        assert "«Сотрудник»" in msg and "«Менеджер»" in msg, msg

        # «Сотрудник» как после переноса: полная роль и сотрудник-образец (со старыми столбцами, если они есть)
        staff = q("INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) "
                  "VALUES ('Сотрудник','staff','[\"deals.edit\"]','all','all',1)").lastrowid
        if with_legacy:
            q("INSERT INTO users (name,email,password_hash,role,deal_access,task_access,contact_access,company_access,"
              "permissions_json,role_id) VALUES ('Анна','anna@example.test','h','member','own','all','all','all',"
              "'{}',?)", staff)
        else:
            q("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Анна','anna@example.test','h',?)", staff)
        uid, warn = insert_user(q, {"name": "Новенький", "email": "new@example.test", "role": "member"}, "h")
        if with_legacy:
            row = q("SELECT role_id, role, deal_access, permissions_json FROM users WHERE id=?", uid).fetchone()
            assert row == (staff, "member", "own", "{}"), row
        else:
            assert q("SELECT role_id FROM users WHERE id=?", uid).fetchone()[0] == staff
        assert warn is None

        # явная роль из файла, своя роль без образца → предупреждение про откат, только пока столбцы есть
        manager = q("SELECT id FROM roles WHERE builtin='manager'").fetchone()[0]
        q("UPDATE roles SET deal_scope='own' WHERE id=?", manager)
        uid, warn = insert_user(q, {"name": "Петя", "email": "petya@example.test", "role_name": "Менеджер"}, "h")
        assert q("SELECT role_id FROM users WHERE id=?", uid).fetchone()[0] == manager
        if with_legacy:
            assert warn and "откат" in warn, warn
        else:
            assert warn is None, warn

        # роли следующих этапов не назначаются: гость, «отдел»
        assert "назначать нельзя" in exits(lambda: resolve_role(q, {"email": "g@example.test", "role_name": "Гость"}))
        assert "назначать нельзя" in exits(
            lambda: resolve_role(q, {"email": "l@example.test", "role_name": "Руководитель отдела"}))
        # роли нет совсем
        assert "нет в today CRM" in exits(lambda: resolve_role(q, {"email": "x@example.test"}, "Нет такой"))

        # ни одного сотрудника без роли; загрузчик не вернул удалённые столбцы
        assert q("SELECT COUNT(*) FROM users WHERE role_id IS NULL").fetchone()[0] == 0
        assert ("role" in columns()) == with_legacy
        db.close()


check(with_legacy=True)
check(with_legacy=False)

# база до ролей (старая схема): заводит по-старому, без role_id
old = sqlite3.connect(":memory:")
old.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, password_hash TEXT, role TEXT)")
oq = lambda sql, *args: old.execute(sql, args)  # noqa: E731
uid, warn = insert_user(oq, {"name": "Старый", "email": "old@example.test", "role": "member"}, "h")
assert oq("SELECT role FROM users WHERE id=?", uid).fetchone()[0] == "member" and warn is None

print("ok")
