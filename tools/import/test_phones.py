"""Проверка tools/import/phones.py: python3 tools/import/test_phones.py"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from phones import Phones, contact_phones, format_phone, in_text  # noqa: E402

assert format_phone("89161234567") == "+7 (916) 123-45-67"
assert format_phone("8 495 123-45-67 доб. 12") == "+7 (495) 123-45-67 доб. 12"
assert format_phone("+380 44 123 45 67") == "+380 44 123 45 67"
assert format_phone("Иван 89161234567") == "Иван 89161234567"
assert in_text("Иван, звонить на 8 (916) 123-45-67 после 18, ИНН 7701234567") == ["+7 (916) 123-45-67"]
assert in_text("сумма 1234567890") == []

item = {
    "name": "Ольга +7 903 111 22 33",
    "custom_fields_values": [
        {"field_code": "PHONE", "values": [{"value": "8 495 765 43 21", "enum_code": "MOB"},
                                           {"value": "+7 916 123 45 67, +7 916 000 00 00", "enum_code": "WORK"}]},
        {"field_id": 5, "field_code": None, "values": [{"value": "моб. 8-926-555-44-33"}]},
        {"field_id": 6, "field_code": None, "values": [{"value": "8 999 000 00 00"}]},
    ],
}
p = contact_phones(item, {5: "Телефон сотовый", 6: "Бюджет"})
assert p.phone == "+7 (916) 123-45-67", p.phone
assert p.work == "+7 (495) 765-43-21", p.work
assert p.extra == ["+7 (916) 000-00-00"], p.extra

# номер из примечания — только в пустое поле
q = Phones("+7 (916) 123-45-67", "")
q.add_text("рабочий 8 495 111 22 33, мобильный 8 916 999 88 77")
assert (q.phone, q.work, q.extra) == ("+7 (916) 123-45-67", "+7 (495) 111-22-33", [])
print("ok")
