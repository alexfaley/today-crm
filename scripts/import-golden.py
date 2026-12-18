#!/usr/bin/env python3
"""Снимок функций tools/import (Python) для сверки с server/import/sheet.js.

  python3 -I scripts/import-golden.py > tests/import-sheet-golden.json

Запускается вручную после намеренной правки crm_db.py или phones.py. Входы вымышленные.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools", "import"))
from crm_db import clean, is_empty, match_key, merge_tags, clean_email, normalize, render, cell  # noqa: E402
from phones import format_phone, is_mobile, is_masked  # noqa: E402

PHONES = ["+7 900 111-22-33", "8 (900) 111 22 33", "9001112233", "+7(495)123-45-67", "8 495 123 45 67 доб. 12",
          "+7 495 123-45-67, доб 7", "495 1234567 вн. 15", "+375 29 123-45-67", "+1 (212) 555-0100", "тел. 123", "",
          "  ", "89001112233", "+7 800 555-35-35", "7 900 111 22 33", "+7-900-111-22-33", "900 111 22 33 ext 5",
          "+7 (900) 111-22-33 x 4", "12345", "+7 900 111-22-33 и +7 900 111-22-34", "+7 (495) 1234567", "8-495-123-45-67",
          "+7 300 123 45 67", "+7 700 123 45 67", "abc", "8 900 111-22-33 доб. 1234567"]
TEXTS = ["  Иван   Петров ", "Иван Петров", "", None, 5, "a\tb\nc", " ООО «Ромашка» "]
EMPTYS = [("", []), ("-", []), ("—", []), ("–", []), ("Нет", []), ("НЕ НАШЛА", []), ("не нашли", []), ("N/A", []),
          ("ноль", []), ("уточнить", ["Уточнить"]), ("  закрыт ", ["закрыт"]), ("ТАК", ["так"]), ("0", [])]
MATCH = ["https://t.me/ivan_p", "http://www.t.me/Ivan_P/", "@Ivan_P", "t.me/ivan_p", "telegram.me/ivan", "Ivan P", "  @  ",
         "https://telegram.me/Name/", "ivan.p", "tg: @ivan", "HTTPS://T.ME/Upper", "@", ""]
TAGS = [("", ["a"]), ("a, b", ["B", "c"]), ("a,,b", []), ("Тег, тег", ["ТЕГ"]), (None, ["x", " x "]), ("a", ["b"] * 3),
        ("x" * 600, ["y" * 600]), ("Один, Два", ["три"])]
EMAILS = ["Ivan@Example.RU", " a b@c.d ", "bad", "a@b", "a@b.", "x@y.z", "", "A@B.CO ", "двойная@@почта.ру", "name@sub.example.ru"]
NORM = [("12.03.2026", "date", ""), ("1.2.2026", "date", ""), ("2026-03-12", "date", ""), ("2026", "date", ""),
        ("вчера", "date", ""), ("31.12.99", "date", ""), ("https://t.me/a b", "text", "tg"), ("@ivan p", "text", "x"),
        ("ivan p", "text", "TG"), ("ivan p", "text", "Телеграм"), ("ivan p", "text", "ТГ"), ("обычный текст", "text", "Город"),
        ("a b", "select", ""), ("t.me/abc", "url", "Сайт")]
TEMPLATES = [("{Компания} — {Имя}", {"Компания": "Ромашка", "Имя": "Иван"}),
             ("{Компания} — {Имя}", {"Компания": "Ромашка", "Имя": ""}),
             ("{Компания} — {Имя}", {"Компания": "", "Имя": "Иван"}),
             ("{Компания} - {Имя}", {"Компания": "", "Имя": ""}),
             ("{Имя}", {"Имя": " Иван  Петров "}),
             ("№{Номер}: {Имя} – ", {"Номер": "5", "Имя": "Иван"}),
             ("{A}{B}", {"A": "x", "B": "y"}),
             ("{Компания} — {Нет}", {"Компания": "Ромашка"})]


def run(fn, *a):
    try:
        return {"ok": fn(*a)}
    except SystemExit as e:
        return {"error": str(e)}


out = {
    "clean": [{"in": t, "out": clean(t)} for t in TEXTS],
    "is_empty": [{"in": v, "extra": e, "out": is_empty(v, e)} for v, e in EMPTYS],
    "match_key": [{"in": v, "out": match_key(v)} for v in MATCH],
    "merge_tags": [{"old": o, "new": n, "out": merge_tags(o, n)} for o, n in TAGS],
    "clean_email": [{"in": v, "out": clean_email(v)} for v in EMAILS],
    "normalize": [{"value": v, "type": t, "name": n, "out": normalize(v, t, n)} for v, t, n in NORM],
    "render": [{"template": t, "row": r, **run(render, t, r)} for t, r in TEMPLATES],
    "phone": [{"in": v, "out": format_phone(v), "mobile": is_mobile(format_phone(v)), "masked": is_masked(format_phone(v))}
              for v in PHONES],
}
json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
print()
