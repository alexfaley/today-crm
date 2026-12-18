// «Переезд из ОМА»: экран в разметке. Исходник .jsx собирается esbuild во временную папку и рисуется
// react-dom/server в строку: каждое состояние задания рисует свой шаг, токен не попадает в разметку после подключения,
// раздел виден только владельцу, у экрана нет своих цветов и форм (только .btn, .field, Select и var(--…)).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
let dir, S, View, React, render, sections;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'today-migration-screen-'));
  const entry = join(dir, 'entry.jsx');
  await import('node:fs').then(fs =>
    fs.writeFileSync(
      entry,
      `export * from ${JSON.stringify(join(root, 'src/MigrationSettings.jsx'))};
       export { default as React } from 'react';
       export { renderToStaticMarkup } from 'react-dom/server';
       export { settingsSections } from ${JSON.stringify(join(root, 'src/settings-sections.js'))};`,
    ),
  );
  await build({
    entryPoints: [entry],
    outfile: join(dir, 'out.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    // react и react-dom/server — в одной сборке с экраном: одна копия React на всех
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'error',
    nodePaths: [join(root, 'node_modules')],
  });
  S = await import(pathToFileURL(join(dir, 'out.mjs')).href);
  View = S.MigrationView;
  sections = S.settingsSections;
  React = S.React;
  render = S.renderToStaticMarkup;
});
after(() => rmSync(dir, { recursive: true, force: true }));

const OVERVIEW = {
  account: { name: 'Агентство today', subdomain: 'agency' },
  users: [
    { id: 1, name: 'Анна Смирнова', email: 'anna@example.test' },
    { id: 2, name: 'Борис Орлов', email: 'boris@example.test' },
  ],
  pipelines: [
    { id: 1, name: 'Продажи', archived: false },
    { id: 2, name: 'Партнёры', archived: false },
    { id: 3, name: 'Старая 2023', archived: true },
  ],
};
const job = (status, extra = {}) => ({
  id: 7,
  status,
  accountUrl: 'https://agency.amocrm.ru',
  accountName: 'Агентство today',
  error: '',
  overview: ['connected', 'planned', 'failed_export'].includes(status) ? OVERVIEW : null,
  settings: { pipelines: [], loose: false, files: 'open', users: {} },
  pipelines: [],
  loose: null,
  plan: null,
  totals: null,
  hasReport: false,
  seenAt: null,
  ...extra,
});
const CRM_USERS = [
  { id: 10, name: 'Ольга Белова', email: 'ANNA@example.test', role_kind: 'staff' },
  { id: 11, name: 'Гость Гостев', email: 'g@example.test', role_kind: 'guest' },
  { id: 12, name: 'Уволенный Петров', email: 'p@example.test', role_kind: 'staff', disabled_at: '2026-01-01' },
];
const noop = () => {};
const rowRef = () => noop;
function ctlFor(j, extra = {}) {
  const base = {
    job: j,
    loaded: true,
    report: null,
    plan: null,
    roles: [
      { id: 1, name: 'Менеджер', kind: 'staff' },
      { id: 2, name: 'Владелец', kind: 'owner' },
      { id: 3, name: 'Гость', kind: 'guest' },
    ],
    crmUsers: CRM_USERS,
    draft: j?.overview ? S.draftOf(j, CRM_USERS) : null,
    url: '',
    token: '',
    tokenNew: '',
    busy: false,
    errors: {},
    mergeShown: 100,
    confirmCancel: false,
    counts: {},
    rowRef,
    ...Object.fromEntries(
      [
        'setUrl',
        'setToken',
        'setTokenNew',
        'setDraft',
        'moreMerges',
        'connect',
        'buildPlan',
        'saveNames',
        'loadPlan',
        'start',
        'retry',
        'sendToken',
        'cancel',
        'seen',
      ].map(k => [k, noop]),
    ),
  };
  return { ...base, ...extra };
}
// числа по-русски разделены неразрывным пробелом: в проверках обычный
const html = (j, extra) => render(React.createElement(View, { ctl: ctlFor(j, extra) })).replace(/[\u00a0\u202f]/g, ' ');

const SAVED_USERS = { 1: { mode: 'me' }, 2: { mode: 'me' } };
const PLAN = {
  counts: { deals: 1550, contacts: 1380, companies: 410, notes: 5, tasks: 6, files: 212, fileBytes: 1.3 * 1024 ** 3 },
  mergeCount: 3,
  nameConflicts: [{ id: 1, name: 'Продажи', suggest: 'Продажи (ОМА)' }],
  unmappedUsers: [{ srcId: '9', name: 'Уволенный амо' }],
  diskNeeded: 2 * 1024 ** 3,
  diskFree: 10 * 1024 ** 3,
};

test('раздел «Переезд из ОМА» есть у владельца и нет у администратора', () => {
  const owner = { role_kind: 'owner', rights: ['settings.maintenance'] };
  const admin = { role_kind: 'staff', rights: ['settings.maintenance', 'settings.integrations', 'settings.roles'] };
  assert.ok(sections(owner).some(([key]) => key === 'migration'));
  assert.ok(!sections(admin).some(([key]) => key === 'migration'));
  assert.ok(!sections({ role_kind: 'guest', rights: [] }).some(([key]) => key === 'migration'));
  const keys = sections(owner).map(([key]) => key);
  assert.ok(keys.indexOf('migration') > keys.indexOf('fields'));
});

test('без задания: только шаг подключения, поле токена — password без автозаполнения', () => {
  const out = html(null);
  assert.match(out, /1\. Подключение/);
  assert.doesNotMatch(out, /2\. Воронки/);
  assert.match(out, /type="password"[^>]*autoComplete="off"|autoComplete="off"[^>]*type="password"/i);
  assert.match(out, /Как получить токен/);
  assert.match(out, /docs\/admin\/migration\.md/);
});

test('токен из поля формы не попадает в разметку после подключения', () => {
  const secret = 'SECRET-TOKEN-123';
  const before = html(null, { token: secret });
  assert.ok(before.includes('value="' + secret + '"') || before.includes(secret));
  const after = html(job('connected'), { token: '', tokenNew: '' });
  assert.ok(!after.includes(secret));
  assert.doesNotMatch(after, /type="password"/);
  // и в остальных состояниях поле токена пустое
  for (const status of ['exporting', 'planned', 'loading', 'failed_export'])
    assert.doesNotMatch(html(job(status, { plan: status === 'planned' ? PLAN : null })), /type="password"/, status);
});

test('connected: подключение свёрнуто, воронки и сотрудники открыты, галочки по умолчанию', () => {
  const out = html(job('connected'), { counts: { 1: 1240, 2: 'error' } });
  assert.match(out, /Подключено: «Агентство today»/);
  assert.match(out, /2\. Воронки/);
  assert.match(out, /3\. Сотрудники/);
  assert.match(out, /Контакты и компании без сделок/);
  assert.match(out, /сразу в архив/);
  assert.match(out, /1 240 сделок/);
  assert.match(out, /не удалось посчитать/);
  assert.match(out, /…/); // третья воронка ещё считается
  assert.match(out, /только открытых сделок/);
  assert.match(out, /Построить план/);
  assert.match(out, /Отменить переезд/);
  // «Контакты без сделок» включены по умолчанию, архивная воронка ОМА — выключена и сразу в архив
  const draft = S.draftOf(job('connected'), CRM_USERS);
  assert.equal(draft.loose, true);
  assert.deepEqual([draft.pipelines[1].on, draft.pipelines[3].on, draft.pipelines[3].archive], [true, false, true]);
  assert.equal(draft.files, 'open');
});

test('сотрудники: выбран сотрудник CRM с той же почтой, остальные «на меня»; гость и отключённый не предлагаются', () => {
  const draft = S.draftOf(job('connected'), CRM_USERS);
  assert.equal(draft.users[1].pick, 'u:10');
  assert.equal(draft.users[2].pick, 'me');
  // что внутри выпадающих списков (меню закрыты, в разметке их пунктов нет)
  assert.deepEqual(
    S.staffChoices(CRM_USERS).map(u => u.name),
    ['Ольга Белова'],
  );
  assert.deepEqual(
    S.roleChoices(ctlFor(null).roles).map(r => r.name),
    ['Менеджер'],
  );
  const out = html(job('connected'));
  assert.match(out, /Ольга Белова/);
  // «Завести учётку»: имя и почта из ОМА, выбор роли
  const create = html(job('connected'), {
    draft: { ...draft, users: { ...draft.users, 2: { pick: 'create', roleId: '' } } },
  });
  assert.match(create, /Роль по умолчанию/);
  assert.match(create, /boris@example\.test/);
});

test('настройки уходят в форме сервера: воронки по порядку обзора, сотрудники mode me | user | create', () => {
  const j = job('connected');
  const draft = S.draftOf(j, CRM_USERS);
  draft.users[2] = { pick: 'create', roleId: '5' };
  draft.pipelines[2].archive = true;
  assert.deepEqual(S.payloadOf(draft, j), {
    pipelines: [
      { id: 1, archive: false },
      { id: 2, archive: true },
    ],
    loose: true,
    files: 'open',
    users: { 1: { mode: 'user', userId: 10 }, 2: { mode: 'create', roleId: 5 } },
  });
  assert.equal(S.draftIsSaved(draft, j), false);
});

test('ошибка сервера по сотруднику стоит у его строки', () => {
  const text = 'Почта сотрудника ОМА «Борис Орлов» уже есть в CRM у «Х»: выберите этого человека';
  const out = html(job('connected'), { errors: { users: text } });
  assert.equal(out.split(text).length - 1, 1);
});

test('exporting: строки воронок с процентом и «Можно закрыть страницу», шагов настройки нет', () => {
  const out = html(
    job('exporting', {
      pipelines: [
        { id: 1, name: 'Продажи', state: 'exported' },
        { id: 2, name: 'Партнёры', state: 'exporting', step: 'leads', done: 40, total: 100 },
        { id: 3, name: 'Старая', state: 'wait' },
      ],
    }),
  );
  assert.match(out, /Продажи/);
  assert.match(out, /выгружается, 40 %/);
  assert.match(out, /Можно закрыть страницу/);
  assert.doesNotMatch(out, /2\. Воронки/);
  assert.match(out, /Отменить переезд/);
});

test('planned: числа, дубли, конфликт имени с подсказкой, диск, сотрудники без выбора, файлы к повтору', () => {
  const j = job('planned', {
    plan: PLAN,
    settings: { pipelines: [{ id: 1, archive: false }], loose: false, files: 'open', users: SAVED_USERS },
    pipelines: [{ id: 1, name: 'Продажи', state: 'exported', exported: { files_retry: 4, files_failed: 27 } }],
  });
  const draft = S.draftOf(j, CRM_USERS);
  draft.pipelines[2].on = false;
  draft.pipelines[3].on = false;
  draft.loose = false;
  draft.users = { 1: { pick: 'me' }, 2: { pick: 'me' } };
  const out = html(j, { draft });
  assert.match(out, /Сделок 1 550, контактов 1 380, компаний 410, файлов 212 \(1,3 ГБ\)/);
  assert.match(out, /Дублей склеится: 3/);
  assert.match(out, /Показать список/);
  assert.match(out, /value="Продажи \(ОМА\)"/);
  assert.match(out, /Записи этих сотрудников ОМА перейдут на вас/);
  assert.match(out, /Уволенный амо/);
  assert.match(out, /Файлов ждёт повторной попытки: 4/);
  assert.match(out, /Не скачались файлы: 27\. Список с причинами будет в отчёте после переноса\./);
  assert.match(out, /Перенести/);
  assert.doesNotMatch(out, /Не хватает места/);
  const list = html(j, {
    draft,
    plan: {
      ...PLAN,
      merges: [{ kind: 'contact', srcIds: [1, 2], crmId: 55, names: ['Иван', 'Иван П.'], reason: 'phone' }],
    },
  });
  assert.match(list, /Дублей склеится: 1 контакт, 0 компаний/);
  assert.match(list, /href="\/contacts\/55"/);
});

test('planned: места не хватает — кнопка «Перенести» выключена, причина названа', () => {
  const j = job('planned', {
    plan: { ...PLAN, diskNeeded: 5 * 1024 ** 3, diskFree: 1024 ** 3 },
    settings: { pipelines: [{ id: 1, archive: false }], loose: false, files: 'open', users: SAVED_USERS },
  });
  const draft = S.draftOf(j, CRM_USERS);
  draft.pipelines[2].on = false;
  draft.pipelines[3].on = false;
  draft.loose = false;
  draft.users = { 1: { pick: 'me' }, 2: { pick: 'me' } };
  const out = html(j, { draft });
  assert.match(out, /Не хватает места на диске: нужно 5 ГБ, свободно 1 ГБ/);
  assert.match(out, /<button class="btn btn-primary" disabled="">Перенести<\/button>/);
});

test('planned: настройки изменены после плана — план спрятан, просят построить заново', () => {
  const j = job('planned', {
    plan: PLAN,
    settings: { pipelines: [{ id: 1, archive: false }], loose: false, files: 'open', users: {} },
  });
  const out = html(j);
  assert.match(out, /Настройки изменились/);
  assert.doesNotMatch(out, /Дублей склеится/);
});

test('loading: строки воронок, «Можно закрыть страницу», отмена всегда рядом', () => {
  const out = html(
    job('loading', {
      pipelines: [
        { id: 1, name: 'Продажи', state: 'done' },
        { id: 2, name: 'Партнёры', state: 'loading' },
        { id: 3, name: 'Старая', state: 'error', error: 'Не хватило памяти' },
      ],
    }),
  );
  assert.match(out, /5\. Перенос/);
  assert.match(out, /готово/);
  assert.match(out, /переносится/);
  assert.match(out, /Не хватило памяти/);
  assert.match(out, /Можно закрыть страницу: когда перенос закончится, придёт уведомление/);
  assert.match(out, /Отменить переезд/);
});

test('failed_export: короткая ошибка, «Повторить» и «Отменить переезд», всё скачанное сохранено', () => {
  const out = html(job('failed_export', { error: 'ОМА ответила ошибкой (502)' }));
  assert.match(out, /ОМА ответила ошибкой \(502\)/);
  assert.match(out, />Повторить</);
  assert.match(out, />Отменить переезд</);
  assert.match(out, /Всё, что уже скачано, сохранено/);
});

test('paused_auth: поле нового токена и «Продолжить»', () => {
  const out = html(job('paused_auth'));
  assert.match(out, /type="password"/);
  assert.match(out, /autoComplete="off"/);
  assert.match(out, />Продолжить</);
});

const REPORT = {
  id: 7,
  status: 'done',
  accountName: 'Агентство today',
  error: '',
  seenAt: null,
  report: {
    totals: { deals: 100, contacts: 90, companies: 20, merged: 5, failed: 0, filesFailed: 2 },
    pipelines: [
      {
        id: 1,
        name: 'Продажи',
        state: 'done',
        crmName: 'Продажи (ОМА)',
        verify: {
          rows: [
            { what: 'Сделки', amo: 100, crm: 100, skipped: 0, ok: true },
            { what: 'Контакты', amo: 90, crm: 88, skipped: 0, ok: false },
          ],
        },
        merges: [{ kind: 'company', crmId: 31, srcIds: [4, 5], reason: 'inn' }],
        opened: [{ userId: 10, pipelineId: 3 }],
        filesFailed: [
          { note_id: 1, name: 'акт.pdf', error: 'файл удалён в ОМА' },
          { note_id: 2, name: 'счёт.pdf', error: 'нет сети', retry: true },
        ],
      },
    ],
    loose: null,
  },
};

test('done: отчёт со сверкой, склейками, воронками, файлами и кнопкой «Понятно»', () => {
  const out = html(job('done', { hasReport: true }), { report: REPORT });
  assert.match(out, /Перенесено 90 контактов, найдено и склеено 5 дублей/);
  assert.match(out, /Сверка по воронкам/);
  assert.match(out, /расходится/);
  assert.match(out, /сходится/);
  assert.match(out, /href="\/companies\/31"/);
  assert.match(out, /Кому открыты воронки/);
  assert.match(out, /Ольга Белова/);
  assert.match(out, /акт\.pdf/);
  assert.match(out, /файл удалён в ОМА/);
  assert.match(out, /счёт\.pdf/);
  assert.match(out, /временный сбой/);
  assert.match(out, />Понятно</);
  // после «Понятно» кнопки нет, отчёт остаётся
  const seen = html(job('done', { hasReport: true, seenAt: 'x' }), { report: { ...REPORT, seenAt: 'x' } });
  assert.doesNotMatch(seen, />Понятно</);
  assert.match(seen, /Сверка по воронкам/);
  // после отчёта можно начать новый переезд
  assert.match(out, /1\. Подключение/);
});

test('экран держится на готовых компонентах и токенах: нет своих цветов, форм и системных списков', () => {
  const css = readFileSync(join(root, 'src/migration.css'), 'utf8');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  assert.doesNotMatch(css, /border-radius:\s*(?!var\(--radius)/);
  const jsx = readFileSync(join(root, 'src/MigrationSettings.jsx'), 'utf8');
  assert.doesNotMatch(jsx, /<select|<svg|style=\{|#[0-9a-f]{6}\b/);
  for (const m of jsx.matchAll(/<input\b[^>]*?\/?>/gs))
    if (/type="checkbox"/.test(m[0])) assert.match(m[0], /className="check"/);
  const mark = (name, text) => assert.match(jsx, new RegExp(text), name);
  mark('опрос раз в 3 с', 'POLL_MS = 3000');
  mark('опрос ждёт видимой вкладки', "visibilityState === 'visible'");
});

test('проба для владельца не доступна с боя: ничего в server/ её не подключает, Dockerfile её не копирует', () => {
  const script = readFileSync(join(root, 'scripts/dev-migration-demo.mjs'), 'utf8');
  assert.match(script, /НИКОГДА НЕ ДЛЯ БОЯ/);
  assert.doesNotMatch(readFileSync(join(root, 'Dockerfile'), 'utf8'), /dev-migration-demo|COPY scripts/);
  const walk = d =>
    readdirSync(d, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(join(d, e.name)) : /\.(js|mjs)$/.test(e.name) ? [join(d, e.name)] : [],
    );
  for (const file of walk(join(root, 'server')))
    assert.doesNotMatch(readFileSync(file, 'utf8'), /dev-migration-demo|fake-amo/, file);
});
test('Битрикс24 — один секрет, подсказка и выбор лидов до переноса', () => {
  const connect = html(null, { source: 'bitrix24' });
  assert.match(connect, /Переезд из другой CRM/);
  assert.match(connect, /Адрес входящего вебхука/);
  assert.match(connect, /Как получить вебхук/);
  assert.doesNotMatch(connect, /Адрес аккаунта ОМА/);
  assert.equal(connect.match(/type="password"/g).length, 1);
  const overview = {
    ...OVERVIEW,
    pipelines: [
      { id: 2, name: 'Продажи' },
      { id: 1, name: 'Лиды Битрикс24', leads: true },
    ],
  };
  const j = job('planned', {
    source: 'bitrix24',
    overview,
    plan: { ...PLAN, nameConflicts: [], unmappedUsers: [] },
    settings: { pipelines: [{ id: 2 }, { id: 1 }], files: 'open', loose: false, users: SAVED_USERS },
    pipelines: [{ id: 2 }, { id: 1, exported: { leads: 7 } }],
  });
  assert.match(html(j), /лиды без сделки — 7/);
  const draft = S.draftOf(j, CRM_USERS);
  draft.pipelines[1].on = false;
  assert.deepEqual(
    S.payloadOf(draft, j).pipelines.map(p => p.id),
    [2],
  );
  assert.match(html(j, { draft }), /Постройте план заново/);
  assert.match(html(job('paused_auth', { source: 'bitrix24' })), /Новый вебхук/);
});

test('выгрузка ОМА (CSV): выбор файла вместо токена; воронки без «без сделок» и файлов, сотрудник по имени', () => {
  const connect = html(null, { source: 'amo_csv', file: null });
  assert.match(connect, /Выгрузка ОМА \(CSV\)/);
  assert.match(connect, /Выбрать файл/);
  assert.match(connect, /type="file"/);
  assert.match(connect, /Экспорт/);
  assert.doesNotMatch(connect, /type="password"|Адрес аккаунта ОМА/);
  assert.match(connect, /<button class="btn btn-primary" disabled="">Загрузить<\/button>/);
  const picked = html(null, { source: 'amo_csv', file: { name: 'deals.csv', size: 1.2 * 1024 ** 2 } });
  assert.match(picked, /deals\.csv · 1,2 МБ/);
  assert.match(html(null, { source: 'amo_csv', file: { name: 'small.csv', size: 2100 } }), /small\.csv · 3 КБ/);
  assert.match(picked, /<button class="btn btn-primary">Загрузить<\/button>/);

  const overview = {
    source: 'amo_csv',
    account: { name: 'deals.csv' },
    pipelines: [
      { id: 1, name: 'Продажи', archived: false, deals: 1600 },
      { id: 2, name: 'Партнёры', archived: false, deals: 75 },
    ],
    // почты в файле нет: сотрудник CRM подбирается по имени
    users: [
      { id: 'csv-user-a', name: 'ольга белова', email: '' },
      { id: 'csv-user-b', name: 'Неизвестный', email: '' },
    ],
    deals: 1675,
    skipped: { noId: 2, duplicateId: 1 },
  };
  const connected = job('connected', { source: 'amo_csv', accountName: 'deals.csv', overview });
  const page = html(connected);
  assert.match(page, /Загружен файл «deals\.csv»: сделок 1 675, воронок 2/);
  assert.match(page, /без номера сделки в колонке «ID» — 2, повторы номера — 1/);
  assert.match(page, /1 600 сделок/);
  assert.doesNotMatch(page, /Контакты и компании без сделок|только открытых сделок|Завести учётку|Как получить токен/);
  const draft = S.draftOf(connected, CRM_USERS);
  assert.deepEqual(draft.users, { 'csv-user-a': { pick: 'u:10' }, 'csv-user-b': { pick: 'me' } });
  const payload = S.payloadOf(draft, connected);
  assert.equal(payload.loose, false);
  assert.equal(payload.files, 'none');
  // сохранённые сервером настройки файла (loose: false, files: 'none') — тот же черновик, план не «устарел»
  const planned = job('planned', {
    source: 'amo_csv',
    accountName: 'deals.csv',
    overview,
    settings: { ...payload, users: { 'csv-user-a': { mode: 'user', userId: 10 }, 'csv-user-b': { mode: 'me' } } },
    plan: { ...PLAN, counts: { ...PLAN.counts, files: 0, fileBytes: 0 }, nameConflicts: [], unmappedUsers: [] },
    pipelines: [{ id: 1 }, { id: 2 }],
  });
  const plan = html(planned);
  assert.match(plan, /Сделок 1 550, контактов 1 380, компаний 410, примечаний 5/);
  assert.doesNotMatch(plan, /Постройте план заново|файлов/);
  assert.match(
    html(job('exporting', { source: 'amo_csv', pipelines: [{ id: 1, name: 'Продажи' }] })),
    /Разбор файла выгрузки/,
  );
});
