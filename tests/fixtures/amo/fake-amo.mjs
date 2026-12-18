// Поддельный аккаунт ОМА для тестов «Переезда из ОМА»: ответы лежат в JSON рядом, ключ — конечная точка API v4.
//   const counter = {};
//   const fetchImpl = fakeAmoFetch(dir, { counter });  // counter: total, requests[], downloads, byPath{}
//   createAmoClient({ baseUrl: 'https://agency.amocrm.ru', token, fetchImpl, lookup: fakeLookup, sleep: async () => {} })
// Параметры: extraContacts — столько лишних контактов без сделок (id с 10000); authFail(path) → true отдаёт 401; failFiles — Set uuid файлов, чьё скачивание отвечает 404.
// filesDown() → true: хранилище файлов отвечает 503 (counter.filesDown); badHost — Set uuid файлов со ссылкой на чужой хост;
// extraFiles — столько лишних вложений у открытой сделки 101 (примечания с id 90000, uuid f-x<i>);
// denyFiles — Set uuid файлов, чьи сведения в хранилище отвечают 403 при верном токене.
// fileSizes — Map uuid → size в сведениях файла (как у хранилища ОМА); null — size в сведениях нет. Без записи size —
// настоящий размер тела (у bigFiles — нет size).
// bigFiles — Map uuid → { bytes, chunk = 65536, onChunk(i) }: тело файла — поток из bytes байт кусками chunk, без
//   Content-Length; onChunk(i) вызывается перед i-м куском (тест смотрит, что уже лежит на диске).
// extraNotes — примечания как есть, в конец списка (например, с неверным номером).
// Старые вложения (у примечания нет file_uuid): аккаунт отдаёт /download/<file_name> с токеном переходом 302 на
// hb.bizmrg.com/prod_bucket/…?Signature=…, там тело «LEGACY:<имя>». legacyGone — Set имён, на которые аккаунт отвечает 404.
// counter.legacyBodies — запросы тела в корзину, counter.legacyAuth — из них с токеном (должно быть 0).
// bucketExpired — Map имя → сколько первых запросов тела в корзину отвечают 403 (подпись ссылки истекла).
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';

/* global Response, ReadableStream, Buffer */

export const FAKE_BASE = 'https://agency.amocrm.ru';
export const FAKE_TOKEN = 'fake-token-for-tests';

// диск с местом с запасом (4 ТБ свободно): тесты выгрузки не зависят от места на машине, где идут
export const roomyStatfs = () => ({ bavail: 1e9, bsize: 4096, blocks: 2e9 });

export const fakeLookup = async (_host, opts) =>
  opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function fakeAmoFetch(
  fixtureDir,
  {
    counter = {},
    authFail,
    failFiles = new Set(),
    extraContacts = 0,
    filesDown,
    badHost = new Set(),
    extraFiles = 0,
    denyFiles = new Set(),
    fileSizes = new Map(),
    bigFiles = new Map(),
    extraNotes = [],
    legacyGone = new Set(),
    bucketExpired = new Map(),
  } = {},
) {
  const load = name => JSON.parse(fs.readFileSync(path.join(fixtureDir, `${name}.json`), 'utf8'));
  const data = Object.fromEntries(
    [
      'account',
      'users',
      'pipelines',
      'custom_fields',
      'leads',
      'contacts',
      'companies',
      'notes',
      'tasks',
      'events',
    ].map(n => [n, load(n)]),
  );
  for (let i = 0; i < extraContacts; i++) {
    data.contacts.push({
      id: 10000 + i,
      name: `Лишний ${i}`,
      responsible_user_id: 1,
      created_at: 1750000000,
      custom_fields_values: null,
      _embedded: { companies: [] },
    });
  }
  for (let i = 0; i < extraFiles; i++) {
    data.notes.push({
      id: 90000 + i,
      entity_id: 101,
      entity_type: 'leads',
      note_type: 'attachment',
      created_by: 1,
      created_at: 1760300100,
      params: { file_uuid: `f-x${i}`, version_uuid: `v-x${i}`, original_name: `extra-${i}.txt` },
    });
  }
  data.notes.push(...extraNotes);
  counter.total = 0;
  counter.filesDown = 0;
  counter.downloads = 0;
  counter.requests = [];
  counter.byPath = {};
  counter.legacyBodies = 0;
  counter.legacyAuth = 0;

  const ids = (q, key) => q.getAll(key).map(Number);
  function page(q, key, items) {
    const limit = Number(q.get('limit') || 50);
    const p = Number(q.get('page') || 1);
    const slice = items.slice((p - 1) * limit, p * limit);
    if (slice.length === 0) return new Response(null, { status: 204 });
    const body = { _embedded: { [key]: slice } };
    if (p * limit < items.length) body._links = { next: { href: 'next' } };
    return json(body);
  }
  const byId = (items, q) => (q.has('filter[id][]') ? items.filter(x => ids(q, 'filter[id][]').includes(x.id)) : items);

  return async function fetchImpl(rawUrl, init = {}) {
    const url = new URL(String(rawUrl));
    const q = url.searchParams;
    counter.total += 1;
    counter.requests.push(url.host + url.pathname + url.search);
    counter.byPath[url.pathname] = (counter.byPath[url.pathname] || 0) + 1;

    if (url.host === 'drive-b.amocrm.ru' && filesDown?.()) {
      counter.filesDown += 1;
      return new Response('down', { status: 503 });
    }
    if (url.host === 'drive-b.amocrm.ru' && url.pathname.startsWith('/download/')) {
      counter.downloads += 1;
      const uuid = decodeURIComponent(url.pathname.slice('/download/'.length));
      if (failFiles.has(uuid)) return new Response('gone', { status: 404 });
      const big = bigFiles.get(uuid);
      if (big) {
        const chunk = big.chunk ?? 65536;
        let sent = 0;
        let i = 0;
        return new Response(
          new ReadableStream({
            pull(ctrl) {
              if (sent >= big.bytes) return ctrl.close();
              big.onChunk?.(i++);
              const n = Math.min(chunk, big.bytes - sent);
              sent += n;
              ctrl.enqueue(new Uint8Array(n).fill(65));
            },
          }),
          { status: 200 },
        );
      }
      return new Response(`FILE:${uuid}`, { status: 200 });
    }
    if (url.host === 'hb.bizmrg.com') {
      counter.legacyBodies += 1;
      if (init.headers?.Authorization) counter.legacyAuth += 1;
      if (!url.pathname.startsWith('/prod_bucket/1/') || !q.get('Signature'))
        return new Response('denied', { status: 403 });
      const expiredName = decodeURIComponent(url.pathname.slice('/prod_bucket/1/'.length));
      if (bucketExpired.get(expiredName) > 0) {
        bucketExpired.set(expiredName, bucketExpired.get(expiredName) - 1);
        return new Response('Request has expired', { status: 403 });
      }
      return new Response(`LEGACY:${decodeURIComponent(url.pathname.slice('/prod_bucket/1/'.length))}`, {
        status: 200,
      });
    }
    const auth = init.headers?.Authorization;
    if (auth !== `Bearer ${FAKE_TOKEN}` || authFail?.(url.pathname)) return json({ title: 'Unauthorized' }, 401);

    if (url.pathname.startsWith('/download/')) {
      const name = decodeURIComponent(url.pathname.slice('/download/'.length));
      if (legacyGone.has(name)) return new Response('<html>404</html>', { status: 404 });
      const location = `https://hb.bizmrg.com/prod_bucket/1/${encodeURIComponent(name)}?AWSAccessKeyId=k&Expires=1&Signature=s`;
      return new Response(null, { status: 302, headers: { location } });
    }

    if (url.host === 'drive-b.amocrm.ru') {
      const m = url.pathname.match(/^\/v1\.0\/files\/(.+)$/);
      if (!m) return json({}, 404);
      const uuid = decodeURIComponent(m[1]);
      if (failFiles.has(uuid)) return json({ title: 'not found' }, 404);
      if (denyFiles.has(uuid)) return json({ title: 'Forbidden' }, 403);
      const host = badHost.has(uuid) ? 'evil.example.com' : 'drive-b.amocrm.ru';
      return json({
        uuid,
        ...(fileSizes.has(uuid)
          ? fileSizes.get(uuid) === null
            ? {}
            : { size: fileSizes.get(uuid) }
          : bigFiles.has(uuid)
            ? {}
            : { size: Buffer.byteLength(`FILE:${uuid}`) }),
        _links: { download_version: { href: `https://${host}/download/${encodeURIComponent(uuid)}` } },
      });
    }

    const p = url.pathname;
    if (p === '/api/v4/account') return json({ ...data.account, _embedded: data.account._embedded });
    if (p === '/api/v4/users') return page(q, 'users', data.users);
    if (p === '/api/v4/leads/pipelines') return json({ _embedded: { pipelines: data.pipelines } });
    const pm = p.match(/^\/api\/v4\/leads\/pipelines\/(\d+)$/);
    if (pm) {
      const found = data.pipelines.find(x => x.id === Number(pm[1]));
      return found ? json(found) : json({ title: 'not found' }, 404);
    }
    const cf = p.match(/^\/api\/v4\/(leads|contacts|companies)\/custom_fields$/);
    if (cf) return page(q, 'custom_fields', data.custom_fields[cf[1]]);
    if (p === '/api/v4/leads') {
      let items = data.leads;
      if (q.has('filter[pipeline_id]'))
        items = items.filter(l => l.pipeline_id === Number(q.get('filter[pipeline_id]')));
      if (q.get('with') !== 'contacts') items = items.map(({ _embedded, ...rest }) => rest);
      return page(q, 'leads', items);
    }
    if (p === '/api/v4/contacts') return page(q, 'contacts', byId(data.contacts, q));
    if (p === '/api/v4/companies') return page(q, 'companies', byId(data.companies, q));
    const nm = p.match(/^\/api\/v4\/(leads|contacts|companies)\/notes$/);
    if (nm) {
      const want = ids(q, 'filter[entity_id][]');
      return page(
        q,
        'notes',
        data.notes.filter(n => n.entity_type === nm[1] && want.includes(n.entity_id)),
      );
    }
    if (p === '/api/v4/tasks') {
      const want = ids(q, 'filter[entity_id][]');
      return page(
        q,
        'tasks',
        data.tasks.filter(t => t.entity_type === q.get('filter[entity_type]') && want.includes(t.entity_id)),
      );
    }
    if (p === '/api/v4/events') {
      const want = ids(q, 'filter[entity_id][]');
      return page(
        q,
        'events',
        data.events.filter(e => e.type === q.get('filter[type]') && want.includes(e.entity_id)),
      );
    }
    return json({ title: 'not found' }, 404);
  };
}
