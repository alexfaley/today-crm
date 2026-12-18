// today CRM: скин сотрудника . Только на компьютере; на телефоне обычный вид.
// Пока скин включён, он заменяет тему: под ним ставится база (светлая или тёмная), поверх — значения токенов скина
// через style.setProperty (из значения нельзя выйти в свой CSS). Выбор хранится у сотрудника на сервере и копией
// в браузере: до первой отрисовки скин ставит public/theme-boot.js. Аварийный выход — ?skin=off в адресе.
// Свой скин сотрудника — id 'custom': скин с сервера (/api/me/custom-skin), картинки по адресу
// /api/me/custom-skin/files/<имя>; копия в браузере снова проходит проверку.
import { quiet } from '../quiet.js';
import { useSyncExternalStore } from 'react';
import { api } from '../api.js';
import { readLocal, removeLocal, writeLocal, writeLocalJson } from '../storage.js';
import { isPhone } from '../phone.js';
import { checkSkin, FONTS, SKIN_TOKENS } from './skin-check.js';
import { startEffects, stopEffects } from './effects.js';
import { applyTheme } from '../theme.js';
import { appPath } from '../app-base.js';
import winxp from './winxp.json';
import gta6 from './gta6.json';
import barbie from './barbie.json';
import newyear from './newyear.json';
import './skins.css';

const KEY = 'today-crm-skin';
const BOOT = 'today-crm-skin-boot'; // готовые пары «токен → значение» для theme-boot.js
const CUSTOM = 'today-crm-skin-custom'; // копия своего скина: { skin, version }

// наши скины проходят ту же проверку, что и чужие
export const BUILTIN_SKINS = Object.fromEntries(
  Object.entries({ winxp, gta6, barbie, newyear })
    .map(([id, raw]) => [id, checkSkin(raw).skin])
    .filter(([, skin]) => skin),
);

// свой скин: проверенный скин и метка версии (после замены картинки берутся заново, хотя имена те же)
const readCustom = () => {
  try {
    const copy = JSON.parse(readLocal(CUSTOM) || 'null');
    const skin = copy && checkStored(copy.skin);
    return skin ? { skin, version: Number(copy.version) || 0 } : null;
  } catch {
    return null;
  }
};
// копия хранит уже проверенный вид (градиент — строкой CSS): проверка та же, но градиент сверяем по своему виду
function checkStored(skin) {
  if (!skin || typeof skin !== 'object') return null;
  const fill = skin.tokens?.['--select-fill'];
  const plain = { ...skin, tokens: { ...skin.tokens } };
  delete plain.tokens['--select-fill'];
  // в проверенном виде «нет картинки» — пустая строка
  for (const key of ['logo', 'backdrop']) if (plain[key] === '') delete plain[key];
  const checked = checkSkin(plain).skin;
  if (!checked) return null;
  if (fill != null) {
    if (typeof fill !== 'string' || !/^linear-gradient\(\d{1,3}deg(?:, #[0-9a-f]{3,8}){2,4}\)$/i.test(fill))
      return null;
    // порядок токенов как в исходном скине: копия сравнивается с ответом сервера целиком
    checked.tokens = Object.fromEntries(
      Object.keys(skin.tokens).map(key => [key, key === '--select-fill' ? fill : checked.tokens[key]]),
    );
  }
  return checked;
}
let custom = typeof window === 'undefined' ? null : readCustom();
let customLoaded = false;

const skinOf = id => (id === 'custom' ? custom?.skin || null : BUILTIN_SKINS[id] || null);
// адрес картинки скина: наши — из public/skins/<скин>/, свой — с сервера
const fileUrl = (id, file) =>
  id === 'custom'
    ? appPath(`/api/me/custom-skin/files/${file}?v=${custom?.version || 0}`)
    : `${import.meta.env.BASE_URL}skins/${id}/${file}`;

const listeners = new Set();
const notify = () => listeners.forEach(fn => fn());
const off = () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('skin') === 'off';
const stored = () => {
  const value = readLocal(KEY) || '';
  return skinOf(value) ? value : '';
};
let current = typeof window === 'undefined' ? '' : stored();
let signedIn = false;

// какой скин сейчас на экране: выбор сотрудника, кроме телефона и ?skin=off
export const activeSkin = () => (current && !off() && !isPhone() ? skinOf(current) : null);

export function applySkin() {
  const root = document.documentElement;
  for (const token of [...SKIN_TOKENS, '--font', '--skin-backdrop']) root.style.removeProperty(token);
  delete root.dataset.skin;
  delete root.dataset.skinBase;
  stopEffects();
  const skin = activeSkin();
  if (skin) {
    root.dataset.skin = current;
    root.dataset.skinBase = skin.base;
  }
  applyTheme();
  if (!skin) return;
  for (const [token, value] of Object.entries(skin.tokens)) root.style.setProperty(token, value);
  // подложка: адрес собирает наш код из проверенного имени файла
  if (skin.backdrop) root.style.setProperty('--skin-backdrop', `url("${fileUrl(current, skin.backdrop)}")`);
  if (FONTS[skin.font]) root.style.setProperty('--font', FONTS[skin.font]);
  startEffects(skin.effects);
}

// копия скина для public/theme-boot.js: до первой отрисовки страница уже в цветах скина
const saveBoot = () => {
  const skin = current ? skinOf(current) : null;
  if (!skin) return removeLocal(BOOT);
  writeLocalJson(BOOT, {
    base: skin.base,
    tokens: {
      ...skin.tokens,
      ...(FONTS[skin.font] ? { '--font': FONTS[skin.font] } : {}),
      ...(skin.backdrop ? { '--skin-backdrop': `url("${fileUrl(current, skin.backdrop)}")` } : {}),
    },
  });
};

export function setSkin(id, { save = true } = {}) {
  current = skinOf(id) ? id : '';
  if (current) writeLocal(KEY, current);
  else removeLocal(KEY);
  saveBoot();
  applySkin();
  notify();
  if (save && signedIn) api('/me/skin', { method: 'PUT', body: { skin: current } }).catch(quiet('сохранение скина'));
}

// свой скин с сервера: null — нет своего скина. Включённый свой скин без скина на сервере выключается
export function setCustomSkin(skin) {
  customLoaded = true;
  custom = skin ? { skin, version: Date.now() } : null;
  if (custom) writeLocalJson(CUSTOM, custom);
  else removeLocal(CUSTOM);
  if (current === 'custom' && !custom) return setSkin('', { save: false });
  if (current === 'custom') {
    saveBoot();
    applySkin();
  }
  notify();
}
// узнать у сервера, есть ли свой скин (меню скинов, настройки): один запрос за загрузку страницы
export async function loadCustomSkin() {
  if (customLoaded || !signedIn) return custom?.skin || null;
  customLoaded = true;
  const { skin } = await api('/me/custom-skin');
  if (JSON.stringify(skin) !== JSON.stringify(custom?.skin || null)) setCustomSkin(skin);
  return skin;
}

// выход: скин и копия своего скина не остаются в браузере для следующего человека
export function forgetSkin() {
  signedIn = false;
  customLoaded = false;
  custom = null;
  removeLocal(CUSTOM);
  setSkin('', { save: false });
}

// после входа: выбор с сервера главнее копии в браузере
export function adoptSkin(serverSkin) {
  signedIn = true;
  if (serverSkin === 'custom') {
    // свой скин берём с сервера: копия в браузере могла остаться от прежней версии или другого сотрудника
    customLoaded = false;
    loadCustomSkin()
      .then(skin => (skin ? current !== 'custom' && setSkin('custom', { save: false }) : setSkin('', { save: false })))
      .catch(quiet('загрузка своего скина'));
    return;
  }
  // скин не свой: копию другого сотрудника в этом браузере не держим
  if (custom) setCustomSkin(null);
  if ((serverSkin || '') !== current) setSkin(serverSkin || '', { save: false });
}

const subscribe = fn => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useSkin = () => useSyncExternalStore(subscribe, () => current);
// свой скин сотрудника (проверенный) или null
export const useCustomSkin = () => useSyncExternalStore(subscribe, () => custom?.skin || null);
// скин для меню и подписи кнопки: наш или свой
export const skinById = skinOf;
// значки бокового меню скина: { раздел: адрес картинки } или null — наши значки
export const useSkinIcons = () => {
  const id = useSkin();
  const skin = id && !off() && !isPhone() ? skinOf(id) : null;
  if (!skin || !Object.keys(skin.icons).length) return null;
  return Object.fromEntries(Object.entries(skin.icons).map(([key, file]) => [key, fileUrl(id, file)]));
};
// пасхалка скина: { hovers, text } или null
export const useSkinSecret = () => {
  const id = useSkin();
  const skin = id && !off() && !isPhone() ? skinOf(id) : null;
  return skin?.secret || null;
};
// логотип скина на экране: адрес картинки из папки скина (public/skins/<скин>/) или null — наш логотип
export const useSkinLogo = () => {
  const id = useSkin();
  const skin = id && !off() && !isPhone() ? skinOf(id) : null;
  return skin?.logo ? fileUrl(id, skin.logo) : null;
};

// скин ставится сразу при загрузке; телефон (поворот, смена окна) — снимаем или возвращаем
if (typeof window !== 'undefined') {
  applySkin();
  window
    .matchMedia?.('(max-width: 760px) and (hover: none) and (pointer: coarse)')
    .addEventListener?.('change', applySkin);
}
