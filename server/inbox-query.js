// today CRM: выборка заявок «Входящих» — один двигатель для экрана заявок (/api/inbox) и API v4
// (/api/v4/leads/unsorted в server/api-v4.js).
//
// Параметры запроса:
//   pipeline_id   воронка; списком «1,2» или «any» — все воронки (только API v4)
//   state         pending | suspicious | accepted | rejected | all (по умолчанию pending — без подозрительных)
//   q             поиск по названию, имени, компании, почте, телефону в любом написании, сайту
//   created_range, resolved_range  «от~до» в UTC по дате заявки и разбора
//   source        источник заявки (точное совпадение)
import { int, value } from './core.js';
import { leadScopeSql, seePipeline } from './access/policy.js';
import { searchColumnsFor, searchNothing, searchTerms } from './access/present.js';

const STATES = ['pending', 'suspicious', 'accepted', 'rejected', 'all'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function inboxQuery(req) {
  const q = req.query;
  // без see.contact_details слова с цифрами и почты из запроса выброшены (present.js);
  // запрос только из них — пусто
  const state = value(q.state, 20) || 'pending',
    asked = value(q.q, 200).trim(),
    terms = searchTerms(req, asked),
    text = terms.toLocaleLowerCase('ru-RU');
  if (!STATES.includes(state)) return { error: 'Неверный статус' };
  // видимость заявок — политика (воронки роли; разобранные — по охвату сделок)
  const scope = leadScopeSql(req, 'l');
  const p = { ...scope.params, state, q: text };
  const where = [scope.sql];
  const pipes = String(q.pipeline_id ?? '');
  if (pipes !== 'any') {
    const list = pipes.split(',').map(int).filter(Boolean).slice(0, 200);
    // невидимая воронка — как несуществующая
    if (!list.length || !list.every(pid => seePipeline(req, pid))) return { error: 'Укажите воронку' };
    p.pids = JSON.stringify(list);
    where.push('l.pipeline_id IN (SELECT value FROM json_each(@pids))');
  }
  // «Новые» — ждут разбора и не под подозрением; «Под подозрением» — ждут разбора с причиной подозрения (п. 3 рисков)
  if (state === 'pending') where.push("l.status='pending' AND l.suspicious=''");
  else if (state === 'suspicious') where.push("l.status='pending' AND l.suspicious<>''");
  else if (state !== 'all') where.push('l.status=@state');
  // как поиск контактов: «ё» и «е» не различаются, телефон находится в любом написании («8 900 …» = «+7 (900) …»);
  // каждое поле отдельно, чтобы цифры соседних полей не склеивались в чужой номер
  if (searchNothing(asked, terms)) where.push('0');
  else if (text)
    where.push(
      `(${searchColumnsFor(req, 'lead', ['title', 'contact_name', 'company_name', 'email', 'phone', 'website'])
        .map(f => `contains_search(l.${f},@q)`)
        .join(' OR ')})`,
    );
  for (const [key, column] of [
    ['created_range', 'l.created_at'],
    ['resolved_range', 'l.resolved_at'],
  ]) {
    const [from, to] = String(q[key] || '').split('~');
    if (ISO.test(from || '')) {
      p[key + 'From'] = from;
      where.push(`julianday(${column}) >= julianday(@${key}From)`);
    }
    if (ISO.test(to || '')) {
      p[key + 'To'] = to;
      where.push(`julianday(${column}) <= julianday(@${key}To)`);
    }
  }
  if (q.source) {
    p.source = value(q.source, 200);
    where.push('l.source=@source');
  }
  return { where: where.join(' AND '), params: p };
}
