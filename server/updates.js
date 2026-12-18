// today CRM: обновления («установка новых версий» в настройках, кнопка «Обновить» прямо в CRM).
// Схема — docs/UPDATES.md. Сама CRM доступа к Docker не получает: она узнаёт о новой версии из ленты выпусков и кладёт
// заявку в общую папку (TODAY_CRM_UPDATER_DIR), а ставит версию отдельный контейнер-обновлятор (deploy/updater/):
// копия базы, скачивание образа, проверка подписи, перезапуск, проверка, откат при неудаче.
//   TODAY_CRM_UPDATE_FEED  — лента выпусков: адрес GitHub API .../releases/latest или file:/путь.json (для тестов);
//                            пусто или off — проверка выключена, в настройках только номер версии
//   TODAY_CRM_UPDATER_DIR  — общая папка с обновлятором; не задана — кнопки «Обновить» нет (так на нашей боевой:
//                            там выкладка только через deploy/release.sh со сторожем)
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// лента выпусков открытого репозитория; своя сборка задаёт свою или off
const DEFAULT_FEED = 'https://api.github.com/repos/today-crm-official/today-crm/releases/latest';
const CACHE_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 8000;
const NOTES_MAX = 8000;

export const currentVersion = () => ({ version: pkg.version, commit: process.env.TODAY_CRM_COMMIT || '' });

// «v1.2.3» и «1.2.3» → [1, 2, 3]; всё прочее (в том числе «1.2.3-beta») — null: ставим только выпуски
export function parseVersion(value) {
  const match = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(String(value ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}
// a новее b?
export function isNewer(a, b) {
  const x = parseVersion(a),
    y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// выпуск GitHub → то, что показываем; ссылка — только на github.com
export function normalizeRelease(raw) {
  const version = String(raw?.tag_name ?? '').replace(/^v/, '');
  if (!parseVersion(version) || raw?.draft || raw?.prerelease) return null;
  const url = String(raw?.html_url ?? '');
  return {
    version,
    name: String(raw?.name ?? '').slice(0, 200) || version,
    notes: String(raw?.body ?? '')
      .replace(/\r\n/g, '\n')
      .trim()
      .slice(0, NOTES_MAX),
    published_at: raw?.published_at || null,
    url: /^https:\/\/github\.com\//.test(url) ? url : '',
  };
}

const feedUrl = () => {
  const value = (process.env.TODAY_CRM_UPDATE_FEED ?? DEFAULT_FEED).trim();
  return value === 'off' ? '' : value;
};

let cache = { at: 0, latest: null, error: '' };

export async function checkUpdates({ force = false, fetchImpl = fetch } = {}) {
  const feed = feedUrl();
  if (!feed) return { feed: false, latest: null, error: '', checked_at: null };
  if (!force && cache.at && Date.now() - cache.at < CACHE_MS) return { feed: true, ...cacheView() };
  try {
    let raw;
    if (feed.startsWith('file:')) raw = JSON.parse(await readFile(feed.slice(5), 'utf8'));
    else {
      if (!/^https:\/\//.test(feed)) throw new Error('Лента выпусков — только https');
      const response = await fetchImpl(feed, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'today-crm' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Лента выпусков ответила ${response.status}`);
      raw = await response.json();
    }
    const latest = normalizeRelease(raw);
    if (!latest) throw new Error('В ленте нет выпуска с номером версии');
    cache = { at: Date.now(), latest, error: '' };
  } catch (error) {
    cache = { at: Date.now(), latest: cache.latest, error: error.message || 'Не удалось проверить обновления' };
  }
  return { feed: true, ...cacheView() };
}
const cacheView = () => ({
  latest: cache.latest,
  error: cache.error,
  checked_at: cache.at ? new Date(cache.at).toISOString() : null,
});
// для уведомлений: только то, что уже известно, без похода в сеть
export const knownUpdate = () => (cache.latest && isNewer(cache.latest.version, pkg.version) ? cache.latest : null);
export const resetUpdatesCache = () => {
  cache = { at: 0, latest: null, error: '' };
};

// --- обновлятор ---
const updaterDir = () => (process.env.TODAY_CRM_UPDATER_DIR || '').trim();
const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

export function updaterState() {
  const dir = updaterDir();
  if (!dir) return { enabled: false };
  const status = readJson(join(dir, 'status.json'));
  const pending = existsSync(join(dir, 'request.json')) || existsSync(join(dir, 'request.processing'));
  // обновлятор пишет пульс раз в несколько секунд: пульса нет дольше минуты — он не запущен
  const beat = readJson(join(dir, 'heartbeat.json'));
  const alive = !!beat?.at && Date.now() - Date.parse(beat.at) < 60_000;
  return { enabled: true, alive, pending, status };
}

export class UpdateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// заявка на обновление: только на ту версию, что сейчас в ленте и новее установленной, и только одна за раз
export function requestUpdate(version, user) {
  const dir = updaterDir();
  if (!dir) throw new UpdateError(400, 'Обновление из CRM на этом сервере выключено');
  const latest = knownUpdate();
  if (!latest || latest.version !== String(version ?? '').replace(/^v/, ''))
    throw new UpdateError(409, 'Этой версии нет среди доступных обновлений. Проверьте обновления ещё раз');
  const state = updaterState();
  if (state.pending || state.status?.state === 'running') throw new UpdateError(409, 'Обновление уже идёт');
  if (!state.alive) throw new UpdateError(503, 'Обновлятор не запущен. Проверьте на сервере сервис updater');
  const request = {
    id: randomBytes(8).toString('hex'),
    version: latest.version,
    from_version: pkg.version,
    requested_by: user?.name || user?.email || '',
    at: new Date().toISOString(),
  };
  const tmp = join(dir, `.request-${request.id}.json`);
  writeFileSync(tmp, JSON.stringify(request), { mode: 0o644 });
  renameSync(tmp, join(dir, 'request.json'));
  return request;
}

// красная цифра «Обновления»: пока сотрудник не открыл раздел с этой новой версией.
// Кому её показывать (право раздела), решает маршрут: server/routes/updates.js
export function updateBadge(db, user) {
  const latest = knownUpdate();
  if (!latest) return { due: false };
  const seen = db.prepare('SELECT update_seen_version v FROM users WHERE id=?').get(user.id)?.v;
  return { due: seen !== latest.version, version: latest.version };
}
export function markUpdateSeen(db, user) {
  const latest = knownUpdate();
  if (latest) db.prepare('UPDATE users SET update_seen_version=? WHERE id=?').run(latest.version, user.id);
}
