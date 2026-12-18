// today CRM: что делается после входа сотрудника: экраны подкачиваются в простое; язык и валюта (свой язык
// сотрудника или язык CRM, другой, чем сейчас, — перезагрузка на нужном); тема, скин и шаг пинга — выбор сотрудника
// с сервера, одинаковый на компьютере и телефоне; время в CRM для «Журнала действий» (src/presence.js).
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { setLang, urlLang } from './i18n.js';
import { setCurrency } from './money.js';
import { adoptTheme } from './theme.js';
import { adoptSkin } from './skins/skin.js';
import { adoptPingDays } from './ping-days.js';
import { startPresence } from './presence.js';
import { prefetchScreens } from './screens.jsx';
import { quiet } from './quiet.js';

export function useSignedInSetup(auth) {
  useEffect(() => {
    if (auth) prefetchScreens();
  }, [auth]);
  useEffect(() => {
    if (!auth?.id) return;
    api('/settings')
      .then(settings => {
        setCurrency(settings.currency);
        // язык из адреса (?lang, public/theme-boot.js) в этой вкладке важнее языка с сервера: ссылка промо-сайта
        // ведёт в демо на языке сайта, а у демо-директора свой язык
        if (!urlLang()) setLang(auth.lang || settings.lang);
      })
      .catch(quiet('язык и валюта'));
  }, [auth?.id, auth?.lang]);
  useEffect(() => {
    if (auth?.id) adoptTheme(auth.theme);
  }, [auth?.id, auth?.theme]);
  // скин на телефоне не применяется
  useEffect(() => {
    if (auth?.id) adoptSkin(auth.skin);
  }, [auth?.id, auth?.skin]);
  useEffect(() => {
    if (auth?.id) adoptPingDays(auth.ping_days);
  }, [auth?.id, auth?.ping_days]);
  const user = auth?.id;
  const [notice, setNotice] = useState(null);
  useEffect(() => {
    if (!user) return;
    return startPresence(value => setNotice(value ? { user, ...value } : null));
  }, [user]);
  return notice?.user === user ? notice : null;
}

// «Мои отчёты» в подменю «Отчёты»: читаются при открытии подменю и после «Сохранить отчёт» (событие страницы)
export function useSavedReportsSync(sectionMenu, setSavedReports) {
  useEffect(() => {
    if (sectionMenu !== 'reports') return;
    api('/me/reports').then(setSavedReports).catch(quiet('мои отчёты'));
  }, [sectionMenu, setSavedReports]);
  useEffect(() => {
    const changed = () => api('/me/reports').then(setSavedReports).catch(quiet('мои отчёты'));
    window.addEventListener('saved-reports-changed', changed);
    return () => window.removeEventListener('saved-reports-changed', changed);
  }, [setSavedReports]);
}
