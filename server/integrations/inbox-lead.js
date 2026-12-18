// today CRM: заявка во «Входящие» снаружи — из открытого API (POST /api/v1/leads) и из звонков и сообщений
// подключений (server/comms/resolve.js). Один код на поля и запись, чтобы заявка из звонка не отличалась от заявки по API
import { cleanText, positiveId } from './http.js';

// поля заявки из присланного: обрезка по длине, почта строчными, название и источник по умолчанию
export const leadFields = (body, defaultSource) => ({
  pipeline_id: positiveId(body.pipeline_id),
  title: cleanText(body.title, 255) || 'Заявка',
  contact_name: cleanText(body.contact_name, 255),
  company_name: cleanText(body.company_name, 255),
  phone: cleanText(body.phone, 80),
  email: cleanText(body.email, 254).toLowerCase(),
  website: cleanText(body.website, 255),
  source: cleanText(body.source, 255) || defaultSource,
  message: cleanText(body.message, 10000),
});

// запись заявки: колонки — ключи lead (leadFields и служебные, например peer_key); номер новой заявки
export function insertInboxLead(db, lead) {
  const columns = Object.keys(lead);
  return db
    .prepare(`INSERT INTO inbox_leads (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...Object.values(lead)).lastInsertRowid;
}
