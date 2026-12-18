// today CRM: расчёты письма на экране без React: своё и цитата, адреса,
// «Re:», кому уйдёт ответ. Вёрстка — src/CommsMail.jsx. Сторож — tests/mail-view.test.js
import { t, tn } from './i18n.js';

// начало цитаты: строка «> …», «-----Original Message-----», «… пишет:», «On … wrote:», «От: …» почтовых программ
const QUOTE_HEAD = [
  /^\s*>/,
  /^\s*-{2,}\s*(original message|исходное сообщение|пересылаемое сообщение|forwarded message)/i,
  /^\s*(on\s.+wrote:|.+\s(пишет|написал|написала)\s*:)\s*$/i,
  /^\s*(от|from)\s*:\s*\S+@\S+/i,
];

// текст письма → { own, quote }: своё и цитата прежних писем (свёрнута под «›»)
export function splitQuote(text) {
  const lines = String(text || '').split('\n');
  const at = lines.findIndex(line => QUOTE_HEAD.some(re => re.test(line)));
  if (at <= 0) return { own: String(text || '').trim(), quote: at === 0 ? String(text).trim() : '' };
  return { own: lines.slice(0, at).join('\n').trim(), quote: lines.slice(at).join('\n').trim() };
}
// первая строка цитаты без «>» — для свёрнутой строки «› …»
export const quoteLine = quote =>
  String(quote || '')
    .split('\n')
    .map(line => line.replace(/^[\s>]+/, '').trim())
    .find(line => line && !QUOTE_HEAD.slice(1).some(re => re.test(line))) || '';

// человек письма: адрес, а если адрес скрыт правами — имя
const HIDDEN = 'скрыто';
export const personText = person =>
  !person ? '' : person.address && person.address !== HIDDEN ? person.address : person.name || t('скрыто');
export const personName = person => person?.name || person?.address || '';
export const peopleText = list => (list || []).map(personText).filter(Boolean).join(', ');

// тема ответа: одно правило с сервером
export { replySubject } from './mail-subject.js';

// кому уйдёт ответ на письмо: входящее — отправителю, своё — тем же адресатам; «всем» — ещё и копии без своего ящика
export function replyPeople(row, all, mailbox) {
  const mail = row?.mail || {};
  const own = String(mailbox || '').toLowerCase();
  const notOwn = person => person && (person.address || person.name) && String(person.address).toLowerCase() !== own;
  const to = (row?.direction === 'incoming' ? [mail.from] : mail.to || []).filter(notOwn);
  if (!all) return { to, cc: [] };
  const rest = row?.direction === 'incoming' ? [...(mail.to || []), ...(mail.cc || [])] : mail.cc || [];
  const seen = new Set(to.map(personText));
  const cc = rest.filter(person => notOwn(person) && !seen.has(personText(person)) && seen.add(personText(person)));
  return { to, cc };
}

// «ответ в переписке „…“, N писем»: письмо не первое в цепочке
export const threadNote = item =>
  item?.thread_count > 1 && !item.thread_first
    ? t('ответ в переписке «{0}», {1}', {
        0: item.thread_subject || t('без темы'),
        1: `${item.thread_count} ${tn(item.thread_count, 'письмо', 'письма', 'писем')}`,
      })
    : '';

// адреса строкой «a@b.ru, c@d.ru» → список; неверные — отдельно
const ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
export function parseAddressInput(text) {
  const items = String(text || '')
    .split(/[\s,;]+/)
    .map(item => item.replace(/^<|>$/g, '').trim())
    .filter(Boolean);
  return { list: items.filter(item => ADDRESS.test(item)), bad: items.filter(item => !ADDRESS.test(item)) };
}

// черновик письма в окне чата: { reply, all } или { contact } или null (писать некому или выбранное письмо ещё
// грузится). reply — выбранное «Ответить»: { id, all }; его нет среди загруженных писем — только loaded с тем же
// номером, другим письмом не подменяется. Без выбора: письмо контакту из «+» или значка у адреса (mailContact), иначе
// ответ на последнее входящее, иначе новое письмо контакту разговора
export function mailDraftFor({ letters = [], reply = null, loaded = null, mailContact = null, contact = null }) {
  if (reply) {
    const chosen = letters.find(row => row.id === reply.id) || (loaded?.id === reply.id ? loaded : null);
    return chosen ? { reply: chosen, all: !!reply.all } : null;
  }
  const last = letters.findLast(row => row.direction === 'incoming') || letters.at(-1) || null;
  if (mailContact && (!last || last.contact_id !== mailContact.id)) return { contact: mailContact };
  if (last) return { reply: last, all: false };
  return contact ? { contact } : null;
}
