"""Роль сотрудника, которого загрузчик заводит в today CRM (роли).

С ролями сотрудник без role_id не входит в CRM, а сервер больше не назначает роль сам: загрузчик обязан её поставить.
Роль берётся так:
  1) явная из файла сотрудников: {"role_name": "Менеджер"};
  2) иначе role="admin" → роль владельца (kind='owner');
  3) иначе роль по имени из --member-role (по умолчанию «Сотрудник» — её получили при переносе сотрудники с полным
     доступом, как раньше заводил загрузчик).
На этапе 1 нельзя назначать гостевые роли и роли с видимостью «отдел» или «назначенные воронки» — как и сервер
(server/access/policy.js, assignableInStage1). Роли нет или её нельзя назначить — загрузка останавливается
со списком ролей, в базу ничего не пишется (вызов внутри общей транзакции загрузчика).
Старые столбцы прав (role, deal_access, task_access, contact_access, company_access, permissions_json) пишутся, только
если они есть в базе (PRAGMA table_info(users)): с этапа 4 «Гость» today CRM их удаляет после переноса. Если есть —
копируются у сотрудника с той же ролью: так откат на прежнюю версию не расширит права (docs/dev/access.md).
"""

LEGACY = ("deal_access", "task_access", "contact_access", "company_access", "permissions_json")
ALL_LEGACY = ("role",) + LEGACY
DEFAULT_MEMBER_ROLE = "Сотрудник"


def user_columns(q):
    return {row[1] for row in q("PRAGMA table_info(users)").fetchall()}


def has_roles(q):
    """База со схемой ролей (today CRM после этапа 1)?"""
    return "role_id" in user_columns(q)


def legacy_columns(q):
    """Прежние столбцы прав, которые ещё есть в базе (порядок ALL_LEGACY); после этапа 4 — пусто."""
    present = user_columns(q)
    return [c for c in ALL_LEGACY if c in present]


def role_list(q):
    return ", ".join(f"«{r[0]}»" for r in q("SELECT name FROM roles ORDER BY id").fetchall())


def resolve_role(q, user, member_role=DEFAULT_MEMBER_ROLE):
    """id роли для сотрудника из файла --users; SystemExit, если роли нет или её нельзя назначить."""
    if user.get("role_name"):
        name = user["role_name"]
        row = q("SELECT id,kind,deal_scope,pipeline_scope FROM roles WHERE name=?", name).fetchone()
    elif user.get("role", "member") == "admin":
        name = "владелец"
        row = q("SELECT id,kind,deal_scope,pipeline_scope FROM roles WHERE kind='owner'").fetchone()
    else:
        name = member_role
        row = q("SELECT id,kind,deal_scope,pipeline_scope FROM roles WHERE name=?", name).fetchone()
    if not row:
        raise SystemExit(f"Роли «{name}» нет в today CRM (сотрудник {user.get('email')}). Есть: {role_list(q)}. "
                         "Укажите --member-role или role_name в файле сотрудников.")
    role_id, kind, deal_scope, pipeline_scope = row
    if kind == "guest" or deal_scope == "group" or pipeline_scope == "assigned":
        raise SystemExit(f"Роль «{name}» на этапе 1 назначать нельзя (гость, «отдел» или «назначенные воронки"
                         f"») — сотрудник {user.get('email')}. Выберите другую: {role_list(q)}.")
    return role_id, kind


def legacy_fields(q, role_id, kind):
    """Старые столбцы прав для новой учётки — только те, что есть в базе: как у сотрудника с той же ролью;
    владелец — полный доступ. Столбцов нет (этап 4) — {}; образца нет — None."""
    columns = legacy_columns(q)
    if not columns:
        return {}
    if kind == "owner":
        full = {"role": "admin", "deal_access": "all", "task_access": "all", "contact_access": "all",
                "company_access": "all", "permissions_json": "{}"}
        return {c: full[c] for c in columns}
    row = q(f"SELECT {','.join(columns)} FROM users WHERE role_id=? ORDER BY id LIMIT 1", role_id).fetchone()
    if row:
        return dict(zip(columns, row))
    return None  # образца нет — остаются значения по умолчанию, загрузчик предупредит


def insert_user(q, user, password_hash, member_role=DEFAULT_MEMBER_ROLE):
    """Заводит сотрудника с ролью (база с ролями) или по-старому (база до ролей). Возвращает (id, предупреждение)."""
    email = user["email"].lower()
    if not has_roles(q):
        uid = q("INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)", user["name"], email,
                password_hash, user.get("role", "member")).lastrowid
        return uid, None
    role_id, kind = resolve_role(q, user, member_role)
    legacy = legacy_fields(q, role_id, kind)
    warn = None
    if legacy is None:
        legacy = {"role": "member"} if "role" in legacy_columns(q) else {}
        warn = (f"{email}: у роли нет других сотрудников, старые столбцы прав по умолчанию «все» — "
                "при откате на версию до ролей проверьте права вручную")
    cols = ["name", "email", "password_hash", "role_id"] + list(legacy)
    vals = [user["name"], email, password_hash, role_id] + list(legacy.values())
    uid = q(f"INSERT INTO users ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", *vals).lastrowid
    return uid, warn
