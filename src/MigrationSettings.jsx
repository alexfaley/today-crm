import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { fmtNumber, t, tn } from './i18n.js';
import Select from './Select.jsx';
import { assignable, assignableRole } from './access.js';
import { pathForEntity } from './route.js';
import { appPath } from './app-base.js';
import { errorText } from './api-error.js';
import './migration.css';

// «Настройки» → «Переезд из другой CRM» (как это выглядит). Только владелец.
// Пять шагов на одной странице: подключение, воронки, сотрудники, план, перенос; после переноса — отчёт.
// Экран держит черновик настроек у себя и отправляет его целиком (PUT /api/migration/settings) перед планом.
// Токен ОМА живёт только в поле формы: после подключения поле очищается, сервер токен не возвращает.
// Числа сделок воронок запрашиваются по одной и только для воронок, попавших в окно прокрутки (сервер ставит их
// в очередь, мёртвая ОМА отвечает по одной за 45 с).
// Третий источник — выгрузка ОМА файлом CSV (source 'amo_csv', для аккаунта с истёкшей подпиской): файл уходит как
// есть (POST /api/migration/csv), числа сделок приходят в обзоре, контактов без сделок и файлов у выгрузки нет.

export const POLL_MS = 3000;
export const TOKEN_HELP_URL = 'https://github.com/today-crm-official/today-crm/blob/main/docs/admin/migration.md';
// предел файла выгрузки — как у сервера (server/migration/amo-csv.js, CSV_MAX_BYTES): больше не отправляем вовсе
export const CSV_MAX_BYTES = 20 * 1024 * 1024;
const isCsv = job => job?.source === 'amo_csv';

// файл выгрузки ОМА — на сервер как есть, имя в заголовке; ответ — задание с обзором файла
export async function uploadMigrationCsv(file) {
  const response = await fetch(appPath('/api/migration/csv'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'text/csv', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
  });
  // тело ошибки может быть не JSON (прокси, обрыв) — тогда текст по коду ответа
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(errorText(response.status, data));
  return data;
}
const EDITABLE = ['connected', 'planned'];
const LIVE = ['connected', 'exporting', 'planned', 'loading', 'paused_auth', 'failed_export'];
const FINISHED = ['done', 'failed', 'cancelled'];
const POLLED = ['exporting', 'loading'];
const MERGE_PAGE = 100;

const REASONS = {
  phone: 'телефон',
  email: 'почта',
  inn: 'ИНН',
  site: 'сайт',
};
const reasonText = reason => (REASONS[reason] ? t(REASONS[reason]) : reason || '');

export const sizeText = bytes => {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 ** 3) return `${fmtNumber(Math.round((n / 1024 ** 3) * 10) / 10)} ${t('ГБ')}`;
  return `${fmtNumber(Math.ceil(n / 1024 ** 2))} ${t('МБ')}`;
};
const num = n => fmtNumber(Number(n) || 0);
// размер выбранного файла: до мегабайта — в КБ (выгрузка на пару сотен сделок не «1 МБ»), дальше с десятыми МБ
export const fileSizeText = bytes => {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024 ** 2) return `${fmtNumber(Math.max(1, Math.ceil(n / 1024)))} ${t('КБ')}`;
  return `${fmtNumber(Math.round((n / 1024 ** 2) * 10) / 10)} ${t('МБ')}`;
};

// ── черновик настроек ──
const emailKey = email =>
  String(email ?? '')
    .trim()
    .toLowerCase();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// кем станет сотрудник ОМА: сохранённый выбор, иначе сотрудник CRM с той же почтой, иначе «на меня». В файле
// выгрузки почты нет: там сотрудник CRM подбирается по тому же имени (byName)
function userPick(saved, amoUser, crmUsers, byName = false) {
  if (saved?.mode === 'me') return { pick: 'me' };
  if (saved?.mode === 'user') return { pick: `u:${saved.userId}` };
  if (saved?.mode === 'create') return { pick: 'create', roleId: saved.roleId ?? '' };
  const email = emailKey(amoUser.email);
  const name = emailKey(amoUser.name);
  const staff = assignable(crmUsers).filter(u => !u.disabled_at);
  const twin = email
    ? assignable(crmUsers).find(u => emailKey(u.email) === email)
    : byName && name
      ? staff.find(u => emailKey(u.name) === name)
      : null;
  return twin ? { pick: `u:${twin.id}` } : { pick: 'me' };
}

export function draftOf(job, crmUsers = []) {
  const overview = job?.overview;
  const csv = isCsv(job);
  const saved = job?.settings ?? { pipelines: [], loose: false, files: 'open', users: {} };
  const fresh = !saved.pipelines.length && !saved.loose;
  const savedById = new Map(saved.pipelines.map(p => [Number(p.id), p]));
  return {
    pipelines: Object.fromEntries(
      (overview?.pipelines ?? []).map(p => {
        const s = savedById.get(Number(p.id));
        return [
          p.id,
          { on: fresh ? !p.archived : !!s, archive: s ? !!s.archive : !!p.archived, targetName: undefined },
        ];
      }),
    ),
    // у файла выгрузки контактов без сделок и файлов нет: сервер хранит loose: false, files: 'none'
    loose: csv ? false : fresh ? true : saved.loose,
    files: csv ? 'none' : (saved.files ?? 'open'),
    users: Object.fromEntries(
      (overview?.users ?? []).map(u => [u.id, userPick(saved.users?.[u.id], u, crmUsers, csv)]),
    ),
  };
}

// то, что уходит в PUT /api/migration/settings; порядок воронок — порядок обзора ОМА (он же порядок переноса)
export function payloadOf(draft, job) {
  const pipelines = (job?.overview?.pipelines ?? [])
    .filter(p => draft.pipelines[p.id]?.on)
    .map(p => {
      const d = draft.pipelines[p.id];
      const typed = typeof d.targetName === 'string' ? d.targetName.trim() : '';
      const savedName = job.settings.pipelines.find(s => Number(s.id) === Number(p.id))?.targetName;
      const targetName = typed || savedName || null;
      return { id: p.id, archive: d.archive, ...(targetName ? { targetName } : {}) };
    });
  const users = {};
  for (const [id, d] of Object.entries(draft.users)) {
    if (d.pick === 'me') users[id] = { mode: 'me' };
    else if (d.pick === 'create') users[id] = { mode: 'create', ...(d.roleId ? { roleId: Number(d.roleId) } : {}) };
    else if (d.pick.startsWith('u:')) users[id] = { mode: 'user', userId: Number(d.pick.slice(2)) };
  }
  return { pipelines, loose: draft.loose, files: draft.files, users };
}

// настройки, сохранённые в задании, в той же форме, что payloadOf (для сравнения «изменилось ли»)
const canonical = s => ({
  pipelines: (s.pipelines ?? []).map(p => ({
    id: Number(p.id),
    archive: !!p.archive,
    targetName: p.targetName || null,
  })),
  loose: !!s.loose,
  files: s.files ?? 'open',
  users: Object.fromEntries(
    Object.entries(s.users ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, c]) => [
        id,
        c.mode === 'user'
          ? { mode: 'user', userId: Number(c.userId) }
          : c.mode === 'create'
            ? { mode: 'create', roleId: c.roleId ?? null }
            : { mode: 'me' },
      ]),
  ),
});
export const draftIsSaved = (draft, job) => same(canonical(payloadOf(draft, job)), canonical(job.settings));

// новое имя воронки при совпадении названий: введённое, иначе сохранённое, иначе подсказка плана
export const conflictName = (draft, job, conflict) =>
  draft.pipelines[conflict.id]?.targetName ??
  job.settings.pipelines.find(p => Number(p.id) === Number(conflict.id))?.targetName ??
  conflict.suggest;
export const namesChanged = (draft, job) =>
  (job.plan?.nameConflicts ?? []).some(c => {
    const typed = draft.pipelines[c.id]?.targetName;
    const saved = job.settings.pipelines.find(p => Number(p.id) === Number(c.id))?.targetName ?? c.suggest;
    return typeof typed === 'string' && typed.trim() !== saved;
  });

// ── мелкие части ──
const Step = ({ n, title, children, note }) => (
  <section className="settings-card general-card migration-step">
    <div className="settings-card-title">
      <div>
        <h2>
          {n}. {title}
        </h2>
        {note && <p>{note}</p>}
      </div>
    </div>
    <div className="migration-body">{children}</div>
  </section>
);
const Problem = ({ text }) => (text ? <p className="migration-problem">{text}</p> : null);

function pipelineLabel(entry) {
  if (entry.state === 'done') return t('готово');
  if (entry.state === 'error') return t('ошибка');
  if (entry.state === 'loading') return t('переносится');
  if (entry.state === 'exported') return t('выгружена');
  if (entry.state === 'exporting') {
    const percent = entry.total > 0 ? Math.min(100, Math.round((entry.done / entry.total) * 100)) : null;
    return percent === null ? t('выгружается') : t('выгружается, {0} %', { 0: percent });
  }
  return t('ждёт очереди');
}

// строки воронок со статусом: выгрузка (шаг 4) и перенос (шаг 5)
export function ProgressRows({ job }) {
  const rows = [...job.pipelines, ...(job.loose ? [{ ...job.loose, name: t('Контакты и компании без сделок') }] : [])];
  return (
    <ul className="migration-progress">
      {rows.map((entry, i) => (
        <li key={entry.id ?? `loose${i}`} className={'migration-progress-' + entry.state}>
          <strong>{entry.name}</strong>
          <span>{pipelineLabel(entry)}</span>
          {entry.state === 'error' && entry.error && <p className="migration-problem">{entry.error}</p>}
        </li>
      ))}
    </ul>
  );
}

// ── шаг 1: подключение ──
// источник «выгрузка ОМА файлом»: выбор файла и загрузка вместо адреса и токена
function CsvSource({ ctl }) {
  const { busy, errors, file } = ctl;
  const picker = useRef(null);
  return (
    <>
      <div className="migration-row">
        <span>{t('Файл выгрузки')}</span>
        <span className="migration-file">
          <button type="button" className="btn" disabled={busy} onClick={() => picker.current?.click()}>
            {file ? t('Выбрать другой файл') : t('Выбрать файл')}
          </button>
          {file && (
            <span>
              {file.name} · {fileSizeText(file.size)}
            </span>
          )}
        </span>
        <input
          ref={picker}
          type="file"
          hidden
          accept=".csv,text/csv"
          aria-label={t('Файл выгрузки')}
          onChange={e => {
            ctl.setFile(e.target.files?.[0] ?? null);
            e.target.value = '';
          }}
        />
      </div>
      <p className="migration-hint">
        {t('В ОМА: «Сделки» → список → ⋯ → «Экспорт» → CSV. Файл до 20 МБ.')}{' '}
        <a href={TOKEN_HELP_URL + '#выгрузка-ома-csv'} target="_blank" rel="noopener noreferrer">
          {t('Что переносится из файла')}
        </a>
      </p>
      <Problem text={errors.connect} />
      <div className="migration-actions">
        {/* отправка — формой шага (ctl.connect), как у «Подключиться» */}
        <button className="btn btn-primary" disabled={busy || !file}>
          {busy ? t('Загружаем…') : t('Загрузить')}
        </button>
      </div>
    </>
  );
}

function ConnectStep({ ctl }) {
  const { job, url, token, busy, errors } = ctl;
  const bitrix = ctl.source === 'bitrix24';
  const csv = ctl.source === 'amo_csv';
  const connected = job && LIVE.includes(job.status);
  if (connected && isCsv(job)) {
    const skipped = job.overview?.skipped ?? {};
    return (
      <Step n={1} title={t('Файл выгрузки')}>
        <p className="migration-ok">
          {job.overview
            ? t('Загружен файл «{0}»: сделок {1}, воронок {2}', {
                0: job.accountName,
                1: num(job.overview.deals),
                2: num(job.overview.pipelines.length),
              })
            : t('Загружен файл «{0}»', { 0: job.accountName })}
        </p>
        {(skipped.noId > 0 || skipped.duplicateId > 0) && (
          <p className="migration-hint">
            {t('Не перенесутся строки без номера сделки в колонке «ID» — {0}, повторы номера — {1}.', {
              0: num(skipped.noId),
              1: num(skipped.duplicateId),
            })}
          </p>
        )}
      </Step>
    );
  }
  if (connected)
    return (
      <Step n={1} title={t('Подключение')}>
        <p className="migration-ok">
          {job.overview
            ? t('Подключено: «{0}», воронок {1}, {2} {3}', {
                0: job.accountName || job.accountUrl,
                1: num(job.overview.pipelines.length),
                2: num(job.overview.users.length),
                3: tn(job.overview.users.length, 'сотрудник', 'сотрудника', 'сотрудников'),
              })
            : t('Подключено: «{0}»', { 0: job.accountName || job.accountUrl })}
        </p>
      </Step>
    );
  return (
    <Step
      n={1}
      title={t('Подключение')}
      note={
        bitrix
          ? t(
              'Экспериментально: переезд из Битрикс24 проверен на модели его API, на настоящих порталах — пока нет. После переноса сверьте отчёт. Переезд только читает данные Битрикс24.',
            )
          : csv
            ? t(
                'Если подписка ОМА истекла и подключение по токену не работает, перенесите сделки из файла выгрузки: CRM прочитает файл, в ОМА она не ходит. Задачи, файлы и история этапов в выгрузку не входят.',
              )
            : t('Переезд только читает данные из ОМА, там ничего не меняется.')
      }
    >
      <form
        className="migration-form"
        autoComplete="off"
        onSubmit={e => {
          e.preventDefault();
          ctl.connect();
        }}
      >
        <div className="migration-row">
          <span>{t('Источник данных')}</span>
          <Select
            aria-label={t('Источник данных')}
            value={ctl.source ?? 'amo'}
            disabled={busy}
            onChange={e => ctl.setSource(e.target.value)}
          >
            <option value="amo">{t('ОМА')}</option>
            {/* экспериментально: на настоящих порталах переезд ещё не проверен */}
            <option value="bitrix24">{t('Битрикс24 — экспериментально')}</option>
            {/* у аккаунта с истёкшей подпиской API закрыт (402), выгрузка сделок CSV — работает */}
            <option value="amo_csv">{t('Выгрузка ОМА (CSV)')}</option>
          </Select>
        </div>
        {csv && <CsvSource ctl={ctl} />}
        {!bitrix && !csv && (
          <label className="migration-row">
            <span>{t('Адрес аккаунта ОМА')}</span>
            <input
              className="field"
              value={url}
              onChange={e => ctl.setUrl(e.target.value)}
              placeholder="https://agency.amocrm.ru"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}
        {!csv && (
          <>
            <label className="migration-row">
              <span>{bitrix ? t('Адрес входящего вебхука') : t('Токен')}</span>
              <input
                className="field"
                type="password"
                value={token}
                onChange={e => ctl.setToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="migration-hint">
              <a
                href={bitrix ? TOKEN_HELP_URL + '#битрикс24' : TOKEN_HELP_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                {bitrix ? t('Как получить вебхук') : t('Как получить токен')}
              </a>
            </p>
            <Problem text={errors.connect} />
            <div className="migration-actions">
              <button className="btn btn-primary" disabled={busy || (!bitrix && !url.trim()) || !token.trim()}>
                {busy ? t('Подключаем…') : t('Подключиться')}
              </button>
            </div>
          </>
        )}
      </form>
    </Step>
  );
}

// ── шаг 2: воронки ──
function PipelinesStep({ ctl }) {
  const { job, draft, counts } = ctl;
  const csv = isCsv(job);
  const edit = (id, patch) =>
    ctl.setDraft(d => ({ ...d, pipelines: { ...d.pipelines, [id]: { ...d.pipelines[id], ...patch } } }));
  return (
    <Step
      n={2}
      title={t('Воронки')}
      note={
        job.source === 'bitrix24'
          ? t('Лиды без связанной сделки попадут в отдельную воронку. Снимите галочку, чтобы пропустить их.')
          : csv
            ? t(
                'Воронки и этапы — из колонок «Воронка» и «Этап сделки». Повторная загрузка того же файла не создаст копий сделок.',
              )
            : t('Воронки переносятся в том порядке, в каком они стоят в ОМА.')
      }
    >
      <ul className="migration-list">
        {job.overview.pipelines.map(p => {
          const d = draft.pipelines[p.id];
          // у файла число сделок уже в обзоре
          const count = csv ? p.deals : counts[p.id];
          return (
            <li key={p.id} className="migration-pipeline" ref={ctl.rowRef(p.id)}>
              <label>
                <input
                  className="check"
                  type="checkbox"
                  checked={d.on}
                  onChange={e => edit(p.id, { on: e.target.checked })}
                />
                <strong>{p.leads ? t('Лиды Битрикс24') : p.name}</strong>
              </label>
              <span className="migration-count">
                {count === undefined
                  ? '…'
                  : count === 'error'
                    ? t('не удалось посчитать')
                    : p.leads
                      ? t('Всего лидов до отбора — {0}', { 0: num(count) })
                      : `${num(count)} ${tn(count, 'сделка', 'сделки', 'сделок')}`}
              </span>
              <label className={d.on ? '' : 'migration-off'}>
                <input
                  className="check"
                  type="checkbox"
                  checked={d.archive}
                  disabled={!d.on}
                  onChange={e => edit(p.id, { archive: e.target.checked })}
                />
                {t('сразу в архив')}
              </label>
            </li>
          );
        })}
        {/* в выгрузке файлом каждая строка — сделка: контактов без сделок и файлов в ней нет */}
        {!csv && (
          <li className="migration-pipeline">
            <label>
              <input
                className="check"
                type="checkbox"
                checked={draft.loose}
                onChange={e => ctl.setDraft(d => ({ ...d, loose: e.target.checked }))}
              />
              <strong>{t('Контакты и компании без сделок')}</strong>
            </label>
          </li>
        )}
      </ul>
      {!csv && (
        <div className="migration-row">
          <span>{t('Файлы')}</span>
          <Select
            aria-label={t('Файлы')}
            value={draft.files}
            onChange={e => ctl.setDraft(d => ({ ...d, files: e.target.value }))}
          >
            <option value="open">{t('только открытых сделок')}</option>
            <option value="all">{t('все')}</option>
            <option value="none">{t('без файлов')}</option>
          </Select>
        </div>
      )}
    </Step>
  );
}

// ── шаг 3: сотрудники ──
// кого предлагать вместо сотрудника ОМА: включённые сотрудники CRM, не гости; роли для новой учётки: без владельца и гостя
export const staffChoices = crmUsers => assignable(crmUsers).filter(u => !u.disabled_at);
export const roleChoices = roles => (roles ?? []).filter(r => assignableRole(r) && r.kind !== 'owner');
function UsersStep({ ctl }) {
  const { job, draft, crmUsers, roles, errors } = ctl;
  const staff = staffChoices(crmUsers);
  const roleList = roleChoices(roles);
  const edit = (id, patch) => ctl.setDraft(d => ({ ...d, users: { ...d.users, [id]: { ...d.users[id], ...patch } } }));
  const rowError = u => (errors.users && errors.users.includes(`«${u.name}»`) ? errors.users : '');
  const lost = errors.users && !job.overview.users.some(u => errors.users.includes(`«${u.name}»`)) ? errors.users : '';
  return (
    <Step
      n={3}
      title={t('Сотрудники')}
      note={
        job.source === 'bitrix24'
          ? t('Выберите ответственных за записи из Битрикс24.')
          : isCsv(job)
            ? t(
                'Кому в CRM достанутся сделки каждого ответственного из файла. Почты сотрудников в выгрузке нет, поэтому учётку по ней не завести: заведите сотрудника в «Пользователях» и выберите его здесь.',
              )
            : t('Кому в CRM достанутся записи каждого сотрудника ОМА.')
      }
    >
      <ul className="migration-list">
        {job.overview.users.map(u => {
          const d = draft.users[u.id];
          return (
            <li key={u.id} className="migration-user">
              <span className="migration-user-name">
                {u.name}
                {u.email && <small>{u.email}</small>}
              </span>
              <Select aria-label={u.name} value={d.pick} onChange={e => edit(u.id, { pick: e.target.value })}>
                <option value="me">{t('На меня')}</option>
                {staff.map(s => (
                  <option key={s.id} value={`u:${s.id}`}>
                    {s.name}
                  </option>
                ))}
                {!isCsv(job) && <option value="create">{t('Завести учётку')}</option>}
              </Select>
              {d.pick === 'create' && (
                <div className="migration-create">
                  <span>
                    {u.name}
                    {u.email ? ` · ${u.email}` : ''}
                  </span>
                  <Select
                    aria-label={t('Роль')}
                    value={String(d.roleId ?? '')}
                    onChange={e => edit(u.id, { roleId: e.target.value })}
                  >
                    <option value="">{t('Роль по умолчанию')}</option>
                    {roleList.map(r => (
                      <option key={r.id} value={String(r.id)}>
                        {r.name}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <Problem text={rowError(u)} />
            </li>
          );
        })}
      </ul>
      <Problem text={lost} />
      <div className="migration-actions">
        <Problem text={errors.plan} />
        <button
          className="btn btn-primary"
          disabled={ctl.busy || (!Object.values(draft.pipelines).some(p => p.on) && !draft.loose)}
          onClick={ctl.buildPlan}
        >
          {job.status === 'planned' ? t('Построить план заново') : t('Построить план')}
        </button>
      </div>
    </Step>
  );
}

// ── шаг 4: план ──
function MergesList({ merges, shown, onMore }) {
  const list = merges.slice(0, shown);
  return (
    <div className="migration-merges">
      <table className="migration-table">
        <thead>
          <tr>
            <th>{t('Что')}</th>
            <th>{t('Исходные записи')}</th>
            <th>{t('По какому признаку')}</th>
            <th>{t('Карточка в CRM')}</th>
          </tr>
        </thead>
        <tbody>
          {list.map((m, i) => (
            <tr key={i}>
              <td>{m.kind === 'company' ? t('Компания') : t('Контакт')}</td>
              <td>{(m.names?.length ? m.names : (m.srcIds ?? []).map(id => `#${id}`)).join(', ')}</td>
              <td>{reasonText(m.reason)}</td>
              <td>
                {m.crmId ? (
                  <a href={pathForEntity(m.kind, m.crmId)} target="_blank" rel="noopener noreferrer">
                    #{m.crmId}
                  </a>
                ) : (
                  t('склеятся между собой')
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {merges.length > shown && (
        <button className="btn btn-sm" onClick={onMore}>
          {t('Показать ещё')}
        </button>
      )}
    </div>
  );
}

const mergeTotals = merges => ({
  contact: merges.filter(m => m.kind === 'contact').length,
  company: merges.filter(m => m.kind === 'company').length,
});

function PlanStep({ ctl }) {
  const { job, draft, plan, errors } = ctl;
  const p = job.plan;
  const stale = !draftIsSaved(draft, job);
  if (stale)
    return (
      <Step n={4} title={t('План')}>
        <p className="migration-hint">{t('Настройки изменились. Постройте план заново.')}</p>
      </Step>
    );
  const short = p.diskNeeded > p.diskFree;
  const exported = [...job.pipelines, ...(job.loose ? [job.loose] : [])];
  const retryFiles = exported.reduce((sum, e) => sum + (e.exported?.files_retry ?? 0), 0);
  const goneFiles = exported.reduce((sum, e) => sum + (e.exported?.files_failed ?? 0), 0);
  const leads = job.overview.pipelines.find(p => p.leads);
  const dirty = namesChanged(draft, job);
  const totals = plan ? mergeTotals(plan.merges ?? []) : null;
  return (
    <Step n={4} title={t('План')}>
      <p>
        {isCsv(job)
          ? t('Сделок {0}, контактов {1}, компаний {2}, примечаний {3}', {
              0: num(p.counts.deals),
              1: num(p.counts.contacts),
              2: num(p.counts.companies),
              3: num(p.counts.notes),
            })
          : t('Сделок {0}, контактов {1}, компаний {2}, файлов {3} ({4})', {
              0: num(p.counts.deals),
              1: num(p.counts.contacts),
              2: num(p.counts.companies),
              3: num(p.counts.files),
              4: sizeText(p.counts.fileBytes),
            })}
      </p>
      {leads && (
        <p className="migration-hint">
          {draft.pipelines[leads.id].on
            ? t(
                'В воронку «Лиды Битрикс24» попадут только лиды без сделки — {0}. Чтобы исключить их, снимите галочку на шаге «Воронки» и пересчитайте план.',
                { 0: num(job.pipelines.find(e => e.id === leads.id)?.exported?.leads) },
              )
            : t('Лиды Битрикс24 не переносим.')}
        </p>
      )}
      {job.source === 'bitrix24' && (
        <p>{t('Примечаний и записей ленты — {0}, задач — {1}.', { 0: num(p.counts.notes), 1: num(p.counts.tasks) })}</p>
      )}
      <p>
        {totals
          ? t('Дублей склеится: {0}, {1}', {
              0: `${num(totals.contact)} ${tn(totals.contact, 'контакт', 'контакта', 'контактов')}`,
              1: `${num(totals.company)} ${tn(totals.company, 'компания', 'компании', 'компаний')}`,
            })
          : t('Дублей склеится: {0}', { 0: num(p.mergeCount) })}{' '}
        {p.mergeCount > 0 && !plan && (
          <button className="btn btn-sm" onClick={ctl.loadPlan} disabled={ctl.busy}>
            {t('Показать список')}
          </button>
        )}
      </p>
      {plan && plan.merges?.length > 0 && (
        <MergesList merges={plan.merges} shown={ctl.mergeShown} onMore={ctl.moreMerges} />
      )}
      {p.nameConflicts.length > 0 && (
        <div className="migration-conflicts">
          <p>{t('Воронки с такими названиями уже есть в CRM. Дайте новым воронкам другие имена.')}</p>
          {p.nameConflicts.map(c => (
            <label className="migration-row" key={c.id}>
              <span>{c.name}</span>
              <input
                className="field"
                value={conflictName(draft, job, c)}
                maxLength={100}
                onChange={e =>
                  ctl.setDraft(d => ({
                    ...d,
                    pipelines: { ...d.pipelines, [c.id]: { ...d.pipelines[c.id], targetName: e.target.value } },
                  }))
                }
              />
            </label>
          ))}
          {dirty && (
            <div className="migration-actions">
              <button className="btn" onClick={ctl.saveNames} disabled={ctl.busy}>
                {t('Сохранить имена и пересчитать план')}
              </button>
            </div>
          )}
        </div>
      )}
      {p.unmappedUsers.length > 0 && (
        <div className="migration-unmapped">
          <p>
            {job.source === 'bitrix24'
              ? t('Записи этих сотрудников Битрикс24 перейдут на вас')
              : t('Записи этих сотрудников ОМА перейдут на вас')}
          </p>
          <ul>
            {p.unmappedUsers.map(u => (
              <li key={u.srcId}>{u.name}</li>
            ))}
          </ul>
        </div>
      )}
      {p.counts.files > 0 && (
        <p>{t('Места на диске нужно {0}, свободно {1}.', { 0: sizeText(p.diskNeeded), 1: sizeText(p.diskFree) })}</p>
      )}
      {goneFiles > 0 && (
        <p className="migration-hint">
          {t('Не скачались файлы: {0}. Список с причинами будет в отчёте после переноса.', { 0: num(goneFiles) })}
        </p>
      )}
      {retryFiles > 0 && (
        <p className="migration-hint">
          {t('Файлов ждёт повторной попытки: {0}. Перенос скачает их ещё раз.', { 0: num(retryFiles) })}
        </p>
      )}
      {short && (
        <Problem
          text={t('Не хватает места на диске: нужно {0}, свободно {1}.', {
            0: sizeText(p.diskNeeded),
            1: sizeText(p.diskFree),
          })}
        />
      )}
      <Problem text={errors.start} />
      <div className="migration-actions">
        <button className="btn btn-primary" disabled={ctl.busy || short || dirty} onClick={ctl.start}>
          {t('Перенести')}
        </button>
      </div>
    </Step>
  );
}

// ── остановки и паузы ──
function FailedBlock({ ctl }) {
  const { job, busy, errors } = ctl;
  return (
    <Step n={4} title={t('Выгрузка остановилась')}>
      <Problem text={job.error || (job.source === 'bitrix24' ? t('Битрикс24 не отвечает') : t('ОМА не отвечает'))} />
      <p>
        {isCsv(job)
          ? t('Файл выгрузки сохранён на сервере: повтор разберёт его ещё раз.')
          : t('Всё, что уже скачано, сохранено. Повтор продолжит с того же места.')}
      </p>
      <Problem text={errors.retry} />
      <div className="migration-actions">
        <button className="btn btn-primary" disabled={busy} onClick={ctl.retry}>
          {t('Повторить')}
        </button>
        <button className="btn" disabled={busy} onClick={ctl.cancel}>
          {t('Отменить переезд')}
        </button>
      </div>
    </Step>
  );
}

function PausedBlock({ ctl }) {
  const { busy, errors, tokenNew } = ctl;
  const bitrix = ctl.job.source === 'bitrix24';
  return (
    <Step n={4} title={bitrix ? t('Битрикс24 не принимает вебхук') : t('ОМА не принимает токен')}>
      <p>
        {bitrix
          ? t('Вставьте новый вебхук того же портала, чтобы продолжить выгрузку.')
          : t('Вставьте новый токен: выгрузка продолжится с того же места.')}
      </p>
      <form
        className="migration-form"
        autoComplete="off"
        onSubmit={e => {
          e.preventDefault();
          ctl.sendToken();
        }}
      >
        <label className="migration-row">
          <span>{bitrix ? t('Новый вебхук') : t('Новый токен')}</span>
          <input
            className="field"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={tokenNew}
            onChange={e => ctl.setTokenNew(e.target.value)}
          />
        </label>
        <Problem text={errors.token} />
        <div className="migration-actions">
          <button className="btn btn-primary" disabled={busy || !tokenNew.trim()}>
            {t('Продолжить')}
          </button>
        </div>
      </form>
    </Step>
  );
}

// ── шаг 5: перенос ──
function TransferStep({ ctl }) {
  const { job } = ctl;
  const loading = job.status === 'loading';
  return (
    <Step
      n={loading ? 5 : 4}
      title={
        loading
          ? t('Перенос')
          : job.source === 'bitrix24'
            ? t('Выгрузка из Битрикс24')
            : isCsv(job)
              ? t('Разбор файла выгрузки')
              : t('Выгрузка из ОМА')
      }
    >
      <ProgressRows job={job} />
      <p className="migration-hint">
        {loading
          ? t('Можно закрыть страницу: когда перенос закончится, придёт уведомление.')
          : t('Можно закрыть страницу: выгрузка идёт на сервере.')}
      </p>
    </Step>
  );
}

// ── отчёт ──
const userNames = users => new Map((users ?? []).map(u => [String(u.id), u.name]));

export function ReportView({ data, crmUsers, ctl }) {
  const { report, status } = data;
  const entries = [
    ...(report.pipelines ?? []),
    ...(report.loose ? [{ ...report.loose, name: t('Контакты и компании без сделок') }] : []),
  ];
  const totals = report.totals ?? {};
  const merges = entries.flatMap(e => e.merges ?? []);
  const names = userNames(crmUsers);
  const opened = entries.filter(e => e.opened?.length);
  const failedFiles = entries.flatMap(e => (e.filesFailed ?? []).map(f => ({ ...f, pipeline: e.name })));
  // отмена до переноса (на выгрузке или плане): в CRM ничего не легло, итог и сверка пустые — их не показываем
  const cancelled = status === 'cancelled';
  const moved = entries.some(e => e.state === 'done');
  const nothing = cancelled && !moved;
  return (
    <section className="settings-card general-card migration-step migration-report">
      <div className="settings-card-title">
        <div>
          <h2>
            {status === 'done'
              ? t('Переезд закончен')
              : status === 'cancelled'
                ? t('Переезд отменён')
                : t('Переезд остановлен')}
          </h2>
          <p>{data.accountName || data.accountUrl}</p>
        </div>
      </div>
      <div className="migration-body">
        {data.error && <Problem text={data.error} />}
        {nothing && <p>{t('В CRM ничего не перенесено: переезд отменили до переноса.')}</p>}
        {cancelled && moved && (
          <p className="migration-hint">{t('Готовые воронки остались в CRM, остальные не перенесены.')}</p>
        )}
        {!nothing && (
          <>
            <p>
              {t('Перенесено {0}, найдено и склеено {1}', {
                0: `${num(totals.contacts)} ${tn(totals.contacts, 'контакт', 'контакта', 'контактов')}`,
                1: `${num(totals.merged)} ${tn(totals.merged, 'дубль', 'дубля', 'дублей')}`,
              })}
            </p>
            <p className="migration-hint">
              {t('Сделок {0}, компаний {1}.', { 0: num(totals.deals), 1: num(totals.companies) })}
              {totals.failed > 0 && ` ${t('Воронок с ошибкой: {0}.', { 0: num(totals.failed) })}`}
            </p>

            <h3>{t('Сверка по воронкам')}</h3>
            <table className="migration-table">
              <thead>
                <tr>
                  <th>{t('Воронка')}</th>
                  <th>{t('Что')}</th>
                  <th>
                    {data.source === 'bitrix24'
                      ? t('В Битрикс24')
                      : data.source === 'amo_csv'
                        ? t('В файле')
                        : t('В ОМА')}
                  </th>
                  <th>{t('У нас')}</th>
                  <th>{t('Пропущено')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {entries.map((e, i) =>
                  e.state === 'error' ? (
                    <tr key={i} className="migration-bad">
                      <td>{e.name}</td>
                      <td colSpan={5}>{e.error || t('не перенесена')}</td>
                    </tr>
                  ) : e.state !== 'done' ? (
                    <tr key={i} className="migration-bad">
                      <td>{e.name}</td>
                      <td colSpan={5}>{t('не перенесена')}</td>
                    </tr>
                  ) : (
                    (e.verify?.rows ?? []).map((row, j) => (
                      <tr key={`${i}-${j}`} className={row.ok ? '' : 'migration-bad'}>
                        <td>{j === 0 ? e.name : ''}</td>
                        <td>{row.what}</td>
                        <td>{num(row.amo)}</td>
                        <td>{num(row.crm)}</td>
                        <td>{row.skipped ? num(row.skipped) : ''}</td>
                        <td>{row.ok ? t('сходится') : t('расходится')}</td>
                      </tr>
                    ))
                  ),
                )}
              </tbody>
            </table>
          </>
        )}

        {merges.length > 0 && (
          <>
            <h3>{t('Склеенные дубли')}</h3>
            <MergesList
              merges={merges.map(m => ({ ...m, names: null }))}
              shown={ctl.mergeShown}
              onMore={ctl.moreMerges}
            />
          </>
        )}

        {opened.length > 0 && (
          <>
            <h3>{t('Кому открыты воронки')}</h3>
            <ul className="migration-opened">
              {opened.map((e, i) => (
                <li key={i}>
                  <strong>{e.crmName || e.name}</strong>
                  {': '}
                  {e.opened.map(o => names.get(String(o.userId)) || `#${o.userId}`).join(', ')}
                </li>
              ))}
            </ul>
          </>
        )}

        {failedFiles.length > 0 && (
          <>
            <h3>{t('Файлы, которые не скачались')}</h3>
            <table className="migration-table">
              <thead>
                <tr>
                  <th>{t('Файл')}</th>
                  <th>{t('Воронка')}</th>
                  <th>{t('Причина')}</th>
                </tr>
              </thead>
              <tbody>
                {failedFiles.map((f, i) => (
                  <tr key={i}>
                    <td>{f.name || `#${f.note_id}`}</td>
                    <td>{f.pipeline}</td>
                    <td>{f.retry ? t('{0} (временный сбой, не докачан)', { 0: f.error }) : f.error}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        {!data.seenAt && (
          <div className="migration-actions">
            <button className="btn btn-primary" disabled={ctl.busy} onClick={ctl.seen}>
              {t('Понятно')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

// ── экран целиком (чистая раскладка по состоянию; состояние и запросы — в useMigration) ──
export function MigrationView({ ctl }) {
  const { job, loaded } = ctl;
  if (!loaded) return <div className="settings-body">{t('Загружаем…')}</div>;
  const status = job?.status ?? null;
  const live = LIVE.includes(status);
  const editable = EDITABLE.includes(status) && !!job.overview;
  return (
    <div className="settings-body migration-screen">
      <div className="settings-section-heading">
        <div>
          <h2>{t('Переезд из другой CRM')}</h2>
          <p>{t('Перенесите воронки, контакты, компании, задачи и файлы. CRM склеит дубли.')}</p>
        </div>
        {live && (
          <button className="btn" disabled={ctl.busy} onClick={ctl.cancel}>
            {ctl.confirmCancel ? t('Точно отменить?') : t('Отменить переезд')}
          </button>
        )}
      </div>
      {ctl.confirmCancel && <p className="migration-hint">{t('Всё, что уже перенесено в CRM, останется.')}</p>}
      <Problem text={ctl.errors.cancel} />
      {FINISHED.includes(status) && ctl.report && <ReportView data={ctl.report} crmUsers={ctl.crmUsers} ctl={ctl} />}
      <ConnectStep ctl={ctl} />
      {editable && <PipelinesStep ctl={ctl} />}
      {editable && <UsersStep ctl={ctl} />}
      {status === 'planned' && job.plan && <PlanStep ctl={ctl} />}
      {status === 'exporting' && <TransferStep ctl={ctl} />}
      {status === 'paused_auth' && (
        <>
          <PausedBlock ctl={ctl} />
          <TransferStep ctl={ctl} />
        </>
      )}
      {status === 'failed_export' && <FailedBlock ctl={ctl} />}
      {status === 'loading' && <TransferStep ctl={ctl} />}
    </div>
  );
}

// ── состояние и запросы ──
function useCounts(api, job) {
  const [cache, setCache] = useState({});
  const counts = cache.id === job?.id ? (cache.values ?? {}) : {};
  const [seen, setSeen] = useState(() => new Set());
  // у файла выгрузки числа сделок уже в обзоре: запросов нет
  const active = !!job && EDITABLE.includes(job.status) && !!job.overview && !isCsv(job);
  const jobId = job?.id;
  const nodes = useRef(new Map());
  const observer = useRef(null);
  // воронки в окне прокрутки: счёт идёт только для них
  useEffect(() => {
    if (!active || typeof IntersectionObserver === 'undefined') return undefined;
    observer.current = new IntersectionObserver(entries =>
      setSeen(prev => {
        const next = new Set(prev);
        for (const e of entries) if (e.isIntersecting) next.add(Number(e.target.dataset.pipeline));
        return next.size === prev.size ? prev : next;
      }),
    );
    for (const el of nodes.current.values()) observer.current.observe(el);
    return () => observer.current?.disconnect();
  }, [active, jobId]);
  const rowRef = useCallback(
    id => el => {
      if (el) {
        el.dataset.pipeline = String(id);
        nodes.current.set(id, el);
        observer.current?.observe(el);
      } else nodes.current.delete(id);
    },
    [],
  );
  const ids = (job?.overview?.pipelines ?? []).map(p => p.id);
  const noObserver = typeof IntersectionObserver === 'undefined';
  // по одной воронке за раз: следующая стартует, когда ответила предыдущая
  const inflight = useRef(false);
  const want = active ? ids.find(id => (noObserver || seen.has(id)) && counts[id] === undefined) : undefined;
  useEffect(() => {
    if (want === undefined || inflight.current) return undefined;
    inflight.current = true;
    let gone = false;
    api(`/migration/pipelines/${want}/count`)
      .then(
        r => !gone && setCache(c => ({ id: jobId, values: { ...(c.id === jobId ? c.values : {}), [want]: r.count } })),
      )
      .catch(
        () => !gone && setCache(c => ({ id: jobId, values: { ...(c.id === jobId ? c.values : {}), [want]: 'error' } })),
      )
      .finally(() => {
        inflight.current = false;
      });
    return () => {
      gone = true;
      inflight.current = false;
    };
  }, [api, want, jobId]);
  return { counts, rowRef };
}

export function useMigration({ api, onError, onRefresh, users, upload = uploadMigrationCsv }) {
  const [job, setJob] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [report, setReport] = useState(null);
  const [plan, setPlan] = useState(null);
  const [roles, setRoles] = useState(null);
  const [draft, setDraft] = useState(null);
  const [source, setSource] = useState('amo');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [file, setFile] = useState(null);
  const [tokenNew, setTokenNew] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState({});
  const [mergeShown, setMergeShown] = useState(MERGE_PAGE);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const draftFor = useRef(null);
  const reportError = useEffectEvent(error => onError?.(error));
  const fail = (key, error) => setErrors(e => ({ ...e, [key]: error?.message || String(error) }));
  const clear = (...keys) => setErrors(e => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k))));

  const load = useCallback(() => api('/migration').then(j => (setJob(j), setLoaded(true), j)), [api]);
  useEffect(() => {
    load().catch(error => {
      setLoaded(true);
      reportError(error);
    });
  }, [load]);

  // опрос раз в 3 с, пока идёт выгрузка или перенос; вкладка скрыта — стоит, видна — сразу читает и продолжает
  const polled = !!job && POLLED.includes(job.status);
  useEffect(() => {
    if (!polled) return undefined;
    let timer = null;
    const tick = () => load().catch(() => {});
    const start = () => {
      if (timer === null) timer = setInterval(tick, POLL_MS);
    };
    const stop = () => {
      clearInterval(timer);
      timer = null;
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        tick();
        start();
      } else stop();
    };
    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [polled, load]);

  // уведомление о конце переезда и карточки в списках обновляются, когда задание закончилось
  const lastStatus = useRef(null);
  useEffect(() => {
    const status = job?.status ?? null;
    if (lastStatus.current && POLLED.includes(lastStatus.current) && FINISHED.includes(status)) onRefresh?.();
    lastStatus.current = status;
  }, [job?.status, onRefresh]);

  // черновик настроек — один раз на задание
  useEffect(() => {
    if (!job || !job.overview || !EDITABLE.includes(job.status)) return;
    if (draftFor.current === job.id) return;
    draftFor.current = job.id;
    setDraft(draftOf(job, users));
  }, [job, users]);

  // роли для «Завести учётку»
  const needRoles = !!job?.overview && EDITABLE.includes(job.status);
  useEffect(() => {
    if (!needRoles || roles) return;
    api('/roles')
      .then(setRoles)
      .catch(() => setRoles([]));
  }, [api, needRoles, roles]);

  // отчёт законченного задания
  const finished = !!job && FINISHED.includes(job.status);
  useEffect(() => {
    if (!finished) {
      setReport(null);
      return;
    }
    api('/migration/report')
      .then(setReport)
      .catch(() => setReport(null));
  }, [api, finished, job?.id, job?.status]);

  // полный план со списком склеек — по кнопке
  useEffect(() => setPlan(null), [job?.id, job?.status]);

  const run = async (key, work) => {
    setBusy(true);
    clear(key);
    try {
      await work();
      return true;
    } catch (error) {
      fail(key, error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const ctl = {
    job,
    loaded,
    report,
    plan,
    roles,
    crmUsers: users ?? [],
    draft: draft ?? (job?.overview ? draftOf(job, users) : null),
    source,
    setSource: value => {
      setSource(value);
      setToken('');
      setUrl('');
      setFile(null);
      clear('connect');
    },
    url,
    token,
    file,
    setFile: next => {
      setFile(next);
      clear('connect');
      // больше предела сервера — сразу, не отправляя 20 МБ впустую
      if (next && next.size > CSV_MAX_BYTES)
        fail(
          'connect',
          t(
            'Файл больше 20 МБ. Выгрузите сделки из ОМА частями, например по воронкам, и загрузите файлы по очереди: повторная загрузка дольёт новое в те же воронки',
          ),
        );
    },
    tokenNew,
    busy,
    errors,
    mergeShown,
    confirmCancel,
    ...useCounts(api, job),
    setUrl,
    setToken,
    setTokenNew,
    setDraft,
    moreMerges: () => setMergeShown(n => n + MERGE_PAGE),
    connect: () =>
      run('connect', async () => {
        if (source === 'amo_csv') {
          if (!file) return;
          if (file.size > CSV_MAX_BYTES)
            throw new Error(
              t(
                'Файл больше 20 МБ. Выгрузите сделки из ОМА частями, например по воронкам, и загрузите файлы по очереди: повторная загрузка дольёт новое в те же воронки',
              ),
            );
          const next = await upload(file);
          setFile(null);
          setDraft(draftOf(next, users));
          draftFor.current = next.id;
          setJob(next);
          return;
        }
        const next = await api('/migration/connect', {
          method: 'POST',
          body: source === 'bitrix24' ? { source, webhook: token.trim() } : { url: url.trim(), token: token.trim() },
        });
        setToken('');
        setDraft(draftOf(next, users));
        draftFor.current = next.id;
        setJob(next);
      }),
    buildPlan: () =>
      run('plan', async () => {
        clear('users');
        try {
          await api('/migration/settings', { method: 'PUT', body: payloadOf(ctl.draft, job) });
        } catch (error) {
          fail('users', error);
          throw error;
        }
        setJob(await api('/migration/plan', { method: 'POST' }));
      }),
    saveNames: () =>
      run('start', async () => {
        await api('/migration/settings', { method: 'PUT', body: payloadOf(ctl.draft, job) });
        setJob(await api('/migration/plan', { method: 'POST' }));
      }),
    loadPlan: () =>
      run('plan', async () => {
        setPlan(await api('/migration/plan'));
      }),
    start: () =>
      run('start', async () => {
        setJob(await api('/migration/start', { method: 'POST' }));
      }),
    retry: () =>
      run('retry', async () => {
        setJob(await api('/migration/retry', { method: 'POST' }));
      }),
    sendToken: () =>
      run('token', async () => {
        const next = await api('/migration/token', { method: 'POST', body: { token: tokenNew.trim() } });
        setTokenNew('');
        setJob(next);
      }),
    cancel: async () => {
      if (!confirmCancel) {
        setConfirmCancel(true);
        return;
      }
      setConfirmCancel(false);
      await run('cancel', async () => {
        await api('/migration/cancel', { method: 'POST' });
        await load();
      });
    },
    seen: () =>
      run('seen', async () => {
        await api('/migration/seen', { method: 'POST' });
        await load();
        setReport(r => (r ? { ...r, seenAt: new Date().toISOString() } : r));
        onRefresh?.();
      }),
  };
  return ctl;
}

export default function MigrationSettings({ api, users, onError, onRefresh }) {
  const ctl = useMigration({ api, onError, onRefresh, users });
  return <MigrationView ctl={ctl} />;
}
