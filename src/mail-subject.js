// today CRM: тема ответа на письмо — одно правило для сервера (server/comms/actions.js, ответ без своей темы) и браузера
// (src/CommsMail.jsx, тема в черновике). Раньше правил было два, и «Fwd: …», «AW: …» и пустая тема
// расходились. Модуль нужен серверу: строка в Dockerfile. Сторож — tests/mail-view.test.js

export const MAX_SUBJECT = 255;
// приставка ответа: английская, русские почтовые программы, немецкая («AW:» Outlook). «Fwd:» — пересылка: на неё
// отвечают «Re: Fwd: …», как почтовые программы
const REPLY_PREFIX = /^(re|ответ|отв|aw)\s*(\[\d+\])?\s*:/i;

// «Re:» один раз; пустая тема — пустая: «Re:» без темы ничего не говорит
export function replySubject(subject) {
  const value = String(subject ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return '';
  return (REPLY_PREFIX.test(value) ? value : `Re: ${value}`).slice(0, MAX_SUBJECT);
}
