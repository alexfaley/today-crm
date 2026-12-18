// Телефоны при переносе из amoCRM: те же правила, что в tools/import/phones.py и src/phone-mask.js.
// Российский номер по маске +7 (___) ___-__-__, мобильный (код 9xx) в «Мобильный», городской в «Рабочий».
// Номера из чужих мест (имя контакта, свои поля) ищем строгим шаблоном и кладём только в пустые поля.
// Отличие от Python: extra в примечание не идёт, лишние номера дописывает загрузчик в work_phone через «, ».
import { formatPhone, isMaskedPhone, isMobile } from '../../src/phone-mask.js';

export { formatPhone };

// номер внутри текста: +7 или 8 впереди обязательно, иначе ИНН и суммы похожи на телефоны
const IN_TEXT =
  /(?<![\d+])(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)(?:\s*(?:доб|вн|ext)\.?\s*\d{1,6})?/gi;
const PHONE_FIELD = /тел|phone|моб|whats|ватсап|вотсап|номер|сотов/i;

export const parts = raw =>
  String(raw ?? '')
    .split(/[,;\n]+/)
    .map(p => p.trim())
    .filter(Boolean);

// российские номера внутри произвольного текста, по маске
export const inText = text =>
  [...String(text ?? '').matchAll(IN_TEXT)].map(m => formatPhone(m[0])).filter(isMaskedPhone);

export class Phones {
  constructor(phone = '', work = '') {
    this.phone = phone;
    this.work = work;
    this.extra = [];
  }

  known(v) {
    return v === this.phone || v === this.work || this.extra.includes(v);
  }

  // raw: один номер из поля «Телефон». strict: номер из чужого места, только в пустое поле
  add(raw, strict = false) {
    const v = formatPhone(raw);
    if (!v || this.known(v)) return;
    const slot = isMobile(v) || !isMaskedPhone(v) ? 'phone' : 'work';
    if (!this[slot]) this[slot] = v;
    else if (!strict) this.extra.push(v);
  }

  addText(text) {
    for (const v of inText(text)) this.add(v, true);
  }
}

// номера контакта amo: поле PHONE (все значения), свои поля с «тел/phone/моб» в названии, имя контакта
export function contactPhones(item, fieldNames) {
  const out = new Phones();
  const rest = [];
  for (const f of item?.custom_fields_values ?? []) {
    const values = (f.values ?? []).filter(v => v.value != null && v.value !== '').map(v => String(v.value));
    if ((f.field_code ?? '') === 'PHONE') {
      // мобильные из MOB первыми: «Мобильный» берёт тот, что менеджер отметил мобильным
      const ordered = [...(f.values ?? [])].sort(
        (a, b) => (a.enum_code === 'MOB' ? 0 : 1) - (b.enum_code === 'MOB' ? 0 : 1),
      );
      for (const v of ordered) for (const p of parts(v.value)) out.add(p);
    } else if (PHONE_FIELD.test(String(fieldNames?.get(f.field_id) || f.field_name || ''))) {
      rest.push(...values);
    }
  }
  for (const text of rest) out.addText(text);
  out.addText(item?.name || '');
  return { phone: out.phone, work: out.work, extra: out.extra };
}
