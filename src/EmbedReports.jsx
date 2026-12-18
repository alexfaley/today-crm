// today CRM: окно «Отчётов» для промо-сайта (/embed/reports). Страница
// /embed/reports живёт в своём маленьком контейнере (scripts/reports-window.mjs): экран отчётов без бокового меню,
// шапки и входа, только просмотр. Самой CRM за окном нет: щелчок по сделке показывает подсказку «В демо-режиме сделки недоступны».
// Адрес окна: ?tab=day|ceo|rop|compare|control|journal (по умолчанию «Мой день»), ?theme=light|graphite (по умолчанию
// как в системе), ?skin=winxp|gta6|barbie|newyear (только на компьютере, как в CRM). Тему сайт меняет и без перезагрузки:
// window.postMessage({ type: 'today-crm:theme', theme: 'light' | 'graphite' }, '*') в окно рамки; скин — так же
// { type: 'today-crm:skin', skin: 'winxp' | 'gta6' | 'barbie' | 'newyear' | null }. Загрузившись, окно шлёт сайту
// { type: 'today-crm:ready' }. Язык — ?lang=ru|en|sr (по умолчанию русский): данные окна вымышлены на каждом
// языке отдельно, суммы — в рублях, долларах и динарах. Смена языка сообщением { type: 'today-crm:lang', lang }
// перезагружает рамку на той же вкладке.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { lang, t as tr } from './i18n.js';
import { api } from './api.js';
import { REPORT_TABS } from './report-tabs.js';
import { isPhone } from './phone.js';
// не src/skins/skin.js: тот при загрузке сам ставит скин и тему, выбранные в этом браузере
import { FONTS, SKIN_TOKENS, checkSkin } from './skins/skin-check.js';
import winxp from './skins/winxp.json';
import gta6 from './skins/gta6.json';
import barbie from './skins/barbie.json';
import newyear from './skins/newyear.json';
import './skins/skins.css';
import { startEffects, stopEffects } from './skins/effects.js';
import './tokens.css';
import './ui.css';
import './tooltip.css';
import './style.css';
import './pick-menu.css';
import './mobile.css';
import './embed-reports.css';

const Reports = React.lazy(() => import('./Reports.jsx'));
const params = new URLSearchParams(window.location.search);
const TAB_KEYS = REPORT_TABS.map(([key]) => key);
const firstTab = TAB_KEYS.includes(params.get('tab')) ? params.get('tab') : 'day';
const RETRY_MS = 5000;
const Loading = () => <div className="center-load">{tr('Загружаем…')}</div>;

// тема, выбранная сайтом последней: снятый скин возвращает её
let siteTheme = params.get('theme');
function applyTheme() {
  const root = document.documentElement;
  if (root.dataset.skin) return; // скин сам задаёт базу
  if (siteTheme === 'graphite' || siteTheme === 'dark') root.dataset.theme = 'graphite';
  else if (siteTheme === 'light') delete root.dataset.theme;
}
function setTheme(theme) {
  if (theme !== 'graphite' && theme !== 'dark' && theme !== 'light') return;
  siteTheme = theme;
  applyTheme();
}

// скин из адреса или сообщения сайта — те же проверенные скины CRM (src/skins/skin.js), без записи выбора в браузер;
// неизвестный или null снимает скин и возвращает тему сайта. На телефоне скинов нет, как в CRM
const SKINS = { winxp, gta6, barbie, newyear };
function applySkinParam(id) {
  const root = document.documentElement;
  for (const token of [...SKIN_TOKENS, '--font', '--skin-backdrop']) root.style.removeProperty(token);
  delete root.dataset.skin;
  delete root.dataset.skinBase;
  stopEffects();
  const skin = typeof id === 'string' && Object.hasOwn(SKINS, id) ? checkSkin(SKINS[id]).skin : null;
  if (!skin || isPhone()) return applyTheme();
  root.dataset.skin = id;
  root.dataset.skinBase = skin.base;
  if (skin.base === 'dark') root.dataset.theme = 'graphite';
  else delete root.dataset.theme;
  for (const [token, value] of Object.entries(skin.tokens)) root.style.setProperty(token, value);
  if (skin.backdrop)
    root.style.setProperty('--skin-backdrop', `url("${import.meta.env.BASE_URL}skins/${id}/${skin.backdrop}")`);
  if (FONTS[skin.font]) root.style.setProperty('--font', FONTS[skin.font]);
  startEffects(skin.effects);
}
applySkinParam(params.get('skin'));

// другой язык — другие данные и словарь: рамка перезагружается с новым ?lang, без записи в историю сайта
function switchLang(next, tab) {
  if (!['ru', 'en', 'sr'].includes(next) || next === lang()) return;
  const url = new URL(window.location.href);
  url.searchParams.set('lang', next);
  url.searchParams.set('tab', tab);
  window.location.replace(url);
}

function EmbedReports() {
  const [base, setBase] = useState(null),
    [notice, setNotice] = useState(''),
    [attempt, setAttempt] = useState(0),
    [screen, setScreen] = useState(0),
    [hint, setHint] = useState('');
  // вкладка, открытая сейчас: после сбоя окно возвращается на неё, а не на первую
  const tabNow = useRef(firstTab),
    [tabRequest, setTabRequest] = useState({ tab: firstTab });
  useEffect(() => {
    const listen = event => {
      if (event.source !== window.parent) return;
      if (event.data?.type === 'today-crm:theme') setTheme(event.data.theme);
      if (event.data?.type === 'today-crm:skin') applySkinParam(event.data.skin);
      if (event.data?.type === 'today-crm:lang') switchLang(event.data.lang, tabNow.current);
    };
    window.addEventListener('message', listen);
    // сайт шлёт тему и скин после этого сигнала — без гонки с загрузкой окна
    if (window.parent !== window) window.parent.postMessage({ type: 'today-crm:ready' }, '*');
    return () => window.removeEventListener('message', listen);
  }, []);
  // справочники отчёта; окно перезапускается раз в сутки — пока оно поднимается, повторяем
  useEffect(() => {
    let live = true,
      timer = 0;
    Promise.all([api('/me'), api('/pipelines'), api('/pipeline-groups'), api('/pipeline-favorites'), api('/users')])
      .then(([auth, pipelines, pipelineGroups, pipelineFavorites, users]) => {
        if (!live) return;
        setBase({ auth, pipelines, pipelineGroups, pipelineFavorites, users });
        setNotice('');
      })
      .catch(() => {
        if (!live) return;
        setNotice(tr('Данные обновляются, повторяем…'));
        timer = setTimeout(() => setAttempt(n => n + 1), RETRY_MS);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [attempt]);
  const retry = useRef(0);
  useEffect(() => () => clearTimeout(retry.current), []);
  const onError = useCallback(error => {
    // запись в окне закрыта (405, 403): объясняем, экран не трогаем
    if (error?.status === 405 || error?.status === 403) return setHint(tr('Только просмотр'));
    // сбой связи или перезапуск окна: экран отчётов заново, на той же вкладке, справочники — тоже заново
    setNotice(tr('Данные обновляются, повторяем…'));
    clearTimeout(retry.current);
    retry.current = setTimeout(() => {
      setTabRequest({ tab: tabNow.current });
      setScreen(n => n + 1);
      setAttempt(n => n + 1);
    }, RETRY_MS);
  }, []);
  // подсказка внизу окна: сделки и контакты выглядят и нажимаются как в CRM, но за окном CRM нет (пользователь должен понять, что они могут открываться). Гаснет через 3 с, новый щелчок показывает её заново
  const [hintTick, setHintTick] = useState(0);
  const showHint = useCallback(text => {
    setHint(text);
    setHintTick(n => n + 1);
  }, []);
  const dealHint = useCallback(() => showHint(tr('В демо-режиме сделки недоступны')), [showHint]);
  useEffect(() => {
    if (!hint) return undefined;
    const timer = setTimeout(() => setHint(''), 3000);
    return () => clearTimeout(timer);
  }, [hint, hintTick]);
  // ссылка на сделку или контакт любой кнопкой мыши (средняя, Cmd-щелчок) — та же подсказка, без новой вкладки
  const linkClick = useCallback(
    event => {
      const link = event.target.closest?.('a[href]');
      if (!link || /^(https?:|mailto:)/.test(link.getAttribute('href'))) return;
      event.preventDefault();
      dealHint();
    },
    [dealHint],
  );
  const onTab = useCallback(tab => {
    if (tab) tabNow.current = tab;
    // выбранная вкладка в узком окне может стоять за краем строки: подвигаем саму строку. Не scrollIntoView — тот
    // прокрутил бы и страницу сайта вокруг рамки
    requestAnimationFrame(() => {
      const strip = document.querySelector('.rep-tabs'),
        chosen = strip?.querySelector('[aria-selected="true"]');
      if (!chosen) return;
      const left = chosen.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft,
        right = left + chosen.offsetWidth;
      if (left < strip.scrollLeft) strip.scrollLeft = left;
      else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
    });
  }, []);
  return (
    <main className="embed-reports" onClickCapture={linkClick} onAuxClickCapture={linkClick}>
      {notice && (
        <p className="embed-notice" role="status">
          {notice}
        </p>
      )}
      {base ? (
        <React.Suspense fallback={<Loading />}>
          <Reports
            key={screen}
            embed
            tabRequest={tabRequest}
            api={api}
            pipelines={base.pipelines}
            pipelineGroups={base.pipelineGroups}
            pipelineFavorites={base.pipelineFavorites}
            users={base.users}
            auth={base.auth}
            onDeal={dealHint}
            onEntity={dealHint}
            onOpenInbox={dealHint}
            onError={onError}
            onTab={onTab}
          />
        </React.Suspense>
      ) : (
        <Loading />
      )}
      {hint && (
        <p key={hintTick} className="embed-hint" role="status">
          {hint}
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<EmbedReports />);
