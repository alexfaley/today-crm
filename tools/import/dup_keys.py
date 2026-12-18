"""Защита от дублей для загрузчиков на Python: те же функции, что регистрирует сервер (server/duplicate-guard.js).

Триггеры базы (контакты, компании, ИНН) зовут dup_keys(), dup_person(), dup_inn(), dup_inn_field(), dup_company().
Загрузчик, который пишет прямо в базу, регистрирует их через register_duplicate_functions(db), иначе запись падает
«no such function». Нормализация повторяет server/duplicates.js (phoneKeys, emailKeys, siteKey, personKey, innKey,
companyKey) и src/phone-mask.js (splitExt) символ в символ: ключ, записанный загрузчиком, должен совпасть с ключом,
который посчитает сервер. Сверка — tests/duplicate-keys-parity.test.js (те же примеры через JS и через этот файл).
"""
import json
import re
import sqlite3
import sys
from urllib.parse import unquote

# src/phone-mask.js EXT; \d в JS — только 0–9
EXT = re.compile(r"\s*[,;]?\s*(?:доб(?:авочный)?|вн(?:утр(?:енний)?)?|ext|x)\.?\s*:?\s*([0-9]{1,6})\s*$", re.I)
LEGAL = ["ооо", "оао", "зао", "пао", "нао", "ао", "ип", "чп", "тоо", "нко", "ано", "фгуп", "гуп", "муп", "гк",
         "llc", "ltd", "inc", "gmbh", "llp", "plc", "corp", "co"]
LEGAL_WORD = re.compile(r"(^|\s)(" + "|".join(LEGAL) + r")(?=\s|$)")
EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


def _text(raw):
    return "" if raw is None or raw == "" or raw == 0 else str(raw)


def _js_len(text):
    """длина строки в JS (единицы UTF-16)"""
    return len(text.encode("utf-16-le")) // 2


def _fold(text):
    return _text(text).lower().replace("ё", "е")


def _words(text):
    """[^\\p{L}\\p{N}]+ → пробел"""
    return "".join(c if c.isalnum() else " " for c in text)


def split_ext(raw):
    text = _text(raw).strip()
    m = EXT.search(text)
    return text[: m.start()].strip() if m else text


def phone_keys(raw):
    keys = []
    for part in re.split(r"[,;/\n]+", _text(raw)):
        digits = re.sub(r"[^0-9]", "", split_ext(part))
        if len(digits) == 11 and digits[0] == "8":
            digits = "7" + digits[1:]
        if len(digits) == 10 and digits[0] == "9":
            digits = "7" + digits
        if len(digits) >= 7:
            keys.append(digits)
    return keys


def email_keys(raw):
    parts = (p.strip().lower() for p in re.split(r"[\s,;]+", _text(raw)))
    return [p for p in parts if EMAIL.fullmatch(p)]


def company_key(name):
    key = re.sub(r"[«»\"'„“”`’]", " ", _fold(name))
    key = LEGAL_WORD.sub(" ", _words(key))
    key = re.sub(r"\s+", " ", key).strip()
    return key if _js_len(key) >= 2 else ""


def person_key(name):
    words = _words(_fold(name)).split()
    return " ".join(sorted(words, key=lambda w: w.encode("utf-16-be"))) if words else ""


def inn_key(raw):
    digits = re.sub(r"[^0-9]", "", _text(raw))
    return digits if len(digits) in (10, 12) else ""


# ── сайт: hostname из new URL() в JS (WHATWG URL), с IDN в punycode и числовыми адресами IPv4 ──
FORBIDDEN_DOMAIN = set("\x00\t\n\r #/:<>?@[\\]^|%\x7f") | {chr(c) for c in range(0x20)}


def _ipv4_number(part):
    if part.startswith(("0x", "0X")):
        part, base = part[2:], 16
    elif len(part) > 1 and part.startswith("0"):
        part, base = part[1:], 8
    else:
        base = 10
    if part == "":
        return 0
    try:
        return int(part, base) if re.fullmatch(r"[0-9a-fA-F]+", part) else None
    except ValueError:
        return None


def _ends_in_number(host):
    parts = host.split(".")
    if parts[-1] == "":
        if len(parts) == 1:
            return False
        parts.pop()
    last = parts[-1]
    return bool(re.fullmatch(r"[0-9]+", last)) or _ipv4_number(last) is not None and last.lower().startswith("0x")


def _ipv4(host):
    parts = host.split(".")
    if parts[-1] == "" and len(parts) > 1:
        parts.pop()
    if len(parts) > 4:
        return None
    nums = [_ipv4_number(p) for p in parts]
    if any(n is None for n in nums) or any(n > 255 for n in nums[:-1]) or nums[-1] >= 256 ** (5 - len(nums)):
        return None
    value = nums[-1] + sum(n * 256 ** (3 - i) for i, n in enumerate(nums[:-1]))
    return ".".join(str((value >> s) & 255) for s in (24, 16, 8, 0))


def _to_ascii(host):
    labels = []
    for label in host.split("."):
        if label.isascii():
            labels.append(label)
            continue
        try:
            labels.append(label.encode("idna").decode("ascii"))
        except UnicodeError:
            return None
    return ".".join(labels)


def site_key(raw):
    text = _text(raw).strip().lower()
    if not text:
        return ""
    url = text if re.match(r"[a-z]+://", text) else "http://" + text
    url = re.sub(r"[\t\n\r]", "", url)
    rest = url.split("://", 1)[1]
    authority = re.split(r"[/?#\\]", rest, maxsplit=1)[0]
    host = authority.rsplit("@", 1)[-1]
    if host.startswith("["):
        return ""  # IPv6: точки в адресе нет, сайтом не считается
    if ":" in host:
        host, port = host.split(":", 1)
        if not re.fullmatch(r"[0-9]*", port) or (port and int(port) > 65535):
            return ""
    host = unquote(host, errors="replace")
    if not host or any(c in FORBIDDEN_DOMAIN for c in host):
        return ""
    host = _to_ascii(host)
    if host is None or not host:
        return ""
    if _ends_in_number(host):
        host = _ipv4(host)
        if host is None:
            return ""
    host = re.sub(r"^www\.", "", host)
    return host if "." in host else ""


def dup_keys(kind, phone, work_phone, email, website):
    keys = [*("phone:" + k for k in phone_keys(phone) + phone_keys(work_phone)), *("email:" + k for k in email_keys(email))]
    if kind == "company" and site_key(website):
        keys.append("site:" + site_key(website))
    return list(dict.fromkeys(keys))


# «ИНН» отдельным словом, как isInnField в server/duplicate-guard.js
_INN_WORD = re.compile(r"(^|[^0-9a-zа-яё])инн([^0-9a-zа-яё]|$)")


def is_inn_field(name):
    return 1 if _INN_WORD.search(_text(name).lower()) else 0


def register_duplicate_functions(db: sqlite3.Connection):
    det = {"deterministic": True}
    db.create_function("dup_keys", 5, lambda *a: json.dumps(dup_keys(*a), ensure_ascii=False, separators=(",", ":")), **det)
    db.create_function("dup_person", 1, person_key, **det)
    db.create_function("dup_inn", 1, inn_key, **det)
    db.create_function("dup_inn_field", 1, is_inn_field, **det)
    db.create_function("dup_company", 1, company_key, **det)
    # «Всё равно создать» загрузчики не делают: защита базы всегда включена (как dup_allowed сервера вне allowingDuplicates)
    db.create_function("dup_allowed", 0, lambda: 0)


def is_duplicate_error(error):
    return bool(re.search(r"\bDUPLICATE (contact|company|inn)\b", str(error)))


if __name__ == "__main__":
    # сверка с JS: на входе JSON-список примеров, на выходе ключи по каждому (tests/duplicate-keys-parity.test.js)
    cases = json.load(sys.stdin)
    out = [{
        "phone": phone_keys(c), "email": email_keys(c), "site": site_key(c), "person": person_key(c),
        "inn": inn_key(c), "company": company_key(c), "inn_field": is_inn_field(c),
    } for c in cases]
    json.dump(out, sys.stdout, ensure_ascii=False)
