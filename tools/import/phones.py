"""Телефоны при переносе из прежней CRM — те же правила, что в today CRM (src/phone-mask.js).

Российский номер — по маске +7 (___) ___-__-__, мобильный (код 9xx) — в «Мобильный» (contacts.phone), городской —
в «Рабочий» (contacts.work_phone), с «доб.», если он был. Номера других стран и нераспознанное — как есть.
Менеджеры в прежней CRM пишут номера не в те поля: в имя контакта, в свои поля, в примечания. Такие номера ищем строгим
шаблоном (с +7 или 8 впереди, десять цифр после кода) и кладём только в пустые поля.
"""
import re

EXT = re.compile(r"\s*[,;]?\s*(?:доб(?:авочный)?|вн(?:утр(?:енний)?)?|ext|x)\.?\s*:?\s*(\d{1,6})\s*$", re.I)
PHONE_CHARS = re.compile(r"^[\d\s+()\-.]*$")
MASKED = re.compile(r"^\+7 \(\d{3}\) \d{3}-\d{2}-\d{2}( доб\. \d{1,6})?$")
# номер внутри текста: +7 или 8 впереди обязательно, иначе ИНН и суммы похожи на телефоны
IN_TEXT = re.compile(r"(?<![\d+])(?:\+7|8)[\s\-(]*\d{3}[\s\-)]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}(?!\d)"
                     r"(?:\s*(?:доб|вн|ext)\.?\s*\d{1,6})?", re.I)
PHONE_FIELD = re.compile(r"тел|phone|моб|whats|ватсап|вотсап|номер|сотов", re.I)


def split_ext(raw):
    text = str(raw or "").strip()
    m = EXT.search(text)
    return (text[:m.start()].strip(), m.group(1)) if m else (text, "")


def national(raw):
    text = str(raw or "").strip()
    d = re.sub(r"\D", "", text)
    if text.startswith("+"):
        return None if d and d[0] != "7" else d[1:]
    return d[1:] if d[:1] in ("7", "8") else d


def format_phone(raw):
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not text:
        return ""
    main, ext = split_ext(text)
    if not PHONE_CHARS.match(main):
        return text
    d = national(main)
    if d is None or len(d) != 10 or d[0] not in "3489":
        return text
    return f"+7 ({d[:3]}) {d[3:6]}-{d[6:8]}-{d[8:10]}" + (f" доб. {ext}" if ext else "")


def is_masked(v):
    return bool(MASKED.match(v or ""))


def is_mobile(v):
    return is_masked(v) and v[4] == "9"


def parts(raw):
    return [p.strip() for p in re.split(r"[,;\n]+", str(raw or "")) if p.strip()]


def in_text(text):
    """Российские номера внутри произвольного текста, по маске."""
    return [f for f in (format_phone(m.group(0)) for m in IN_TEXT.finditer(str(text or ""))) if is_masked(f)]


class Phones:
    """Раскладка номеров одного контакта: первый мобильный, первый городской, остальное — в extra (для примечания)."""

    def __init__(self, phone="", work=""):
        self.phone, self.work, self.extra = phone, work, []

    def known(self, v):
        return v in (self.phone, self.work) or v in self.extra

    def add(self, raw, strict=False):
        """raw — значение поля «Телефон» прежней CRM (один номер). strict — номер из чужого места: кладём только в пустое поле."""
        v = format_phone(raw)
        if not v or self.known(v):
            return
        slot = "phone" if (is_mobile(v) or not is_masked(v)) else "work"
        if not getattr(self, slot):
            setattr(self, slot, v)
        elif not strict:
            self.extra.append(v)

    def add_text(self, text):
        for v in in_text(text):
            self.add(v, strict=True)


def contact_phones(item, field_names):
    """Номера контакта прежней CRM: поле PHONE (все значения), свои поля с «тел/phone/моб» в названии, имя контакта.

    field_names — {id поля: название}. Возвращает Phones."""
    out = Phones()
    rest = []
    for f in item.get("custom_fields_values") or []:
        values = [str(v.get("value")) for v in (f.get("values") or []) if v.get("value") not in (None, "")]
        if (f.get("field_code") or "") == "PHONE":
            # мобильные из MOB — первыми, чтобы «Мобильный» взял тот, что менеджер отметил мобильным
            ordered = sorted(f.get("values") or [], key=lambda v: 0 if v.get("enum_code") == "MOB" else 1)
            for v in ordered:
                for p in parts(v.get("value")):
                    out.add(p)
        elif PHONE_FIELD.search(str(field_names.get(f.get("field_id")) or f.get("field_name") or "")):
            rest.extend(values)
    for text in rest:
        out.add_text(text)
    out.add_text(item.get("name") or "")
    return out
