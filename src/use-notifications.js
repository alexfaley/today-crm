// today CRM: уведомления тому, кто обслуживает CRM (право settings.maintenance; раньше — администратору):
// корзина перед удалением навсегда, заявки под подозрением. Их число —
// красная цифра на пункте «Настройки»; перечитываются при входе, раз в 5 минут и при переходе в настройки.
// Туда же — напоминание «Поддержать проект» по графику (server/donate-reminder.js) и новая версия в «Обновлениях»
// (server/updates.js), у каждого своя цифра у раздела. Напоминание «Расскажите о today CRM»
// (server/share-reminder.js) — у всех сотрудников, цифра у того же «Поддержать проект».
import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { quiet } from './quiet.js';
import { can, isGuestAuth } from './access.js';

export function useNotifications(auth, view) {
  const [notifications, setNotifications] = useState([]),
    [donate, setDonate] = useState(null),
    [update, setUpdate] = useState(null),
    [share, setShare] = useState(null);
  const userId = auth?.id,
    maintains = can(auth, 'settings.maintenance'),
    // гостю напоминаний нет: раздела «Поддержать проект» у него нет, цифру было бы нечем погасить
    guest = isGuestAuth(auth);
  const loadNotifications = useCallback(() => {
    if (!userId || guest) return;
    api('/me/share-reminder').then(setShare).catch(quiet('напоминание рассказать о CRM'));
    if (!maintains) return;
    api('/notifications').then(setNotifications).catch(quiet('уведомления'));
    api('/me/donate-reminder').then(setDonate).catch(quiet('напоминание о поддержке'));
    api('/updates/badge').then(setUpdate).catch(quiet('новая версия'));
  }, [userId, maintains, guest]);
  useEffect(() => {
    loadNotifications();
    const timer = setInterval(loadNotifications, 300000);
    return () => clearInterval(timer);
  }, [loadNotifications]);
  useEffect(() => {
    if (view === 'settings') loadNotifications();
  }, [view, loadNotifications]);
  return {
    notifications,
    loadNotifications,
    donateDue: !!donate?.due || !!share?.due,
    donate,
    updateDue: !!update?.due,
  };
}
