// Напоминания о задачах в браузере (Notification API), по согласию сотрудника.
// Сервер не опрашиваем: расписание считается по задачам, которые CRM и так загрузила. Поэтому напоминания
// приходят, пока CRM открыта хотя бы в одной вкладке. Настройки — в этом браузере, у каждого сотрудника свои.
import { intlLocale, t } from './i18n.js';
import { readLocal, writeLocalJson } from './storage.js';
import { parseJsonObject } from './json.js';
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import icon from './assets/today-favicon.svg';
import { WINDOW_MS, dayKey, daySummary, dueTasks, parse, summaryText } from './reminder-schedule.js';

const TICK_MS = 30000;
const CHANGED = 'crm:reminders';
const DEFAULTS = { on: false, morning: '09:00', offered: false, seen: {}, summary: '' };

export const MORNING_TIMES = ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00'];
export const remindersSupported = () => typeof window !== 'undefined' && 'Notification' in window;
export const permission = () => (remindersSupported() ? Notification.permission : 'unsupported');

// ── настройки: localStorage + подписка, чтобы карточка в настройках, предложение и таймер видели одно и то же ──
const key = userId => `crm-reminders-${userId}`;
let cache = { raw: null, value: DEFAULTS };
const read = userId => {
  const raw = readLocal(key(userId));
  if (raw !== cache.raw) cache = { raw, value: { ...DEFAULTS, ...parseJsonObject(raw) } };
  return cache.value;
};
export const saveReminders = (userId, patch) => {
  writeLocalJson(key(userId), { ...read(userId), ...patch });
  window.dispatchEvent(new Event(CHANGED));
};
const subscribe = callback => {
  window.addEventListener(CHANGED, callback);
  window.addEventListener('storage', callback);
  return () => {
    window.removeEventListener(CHANGED, callback);
    window.removeEventListener('storage', callback);
  };
};
export const useReminderSettings = userId =>
  useSyncExternalStore(
    subscribe,
    () => read(userId),
    () => DEFAULTS,
  );

// включение — только по нажатию сотрудника: браузер спрашивает разрешение один раз
export async function enableReminders(userId) {
  if (!remindersSupported()) return 'unsupported';
  const result =
    Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  saveReminders(userId, { on: result === 'granted', offered: true });
  return result;
}

const clock = date => date.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
const show = (title, options, onClick) => {
  const note = new Notification(title, { icon, lang: 'ru', ...options });
  note.onclick = () => {
    window.focus();
    onClick?.();
    note.close();
  };
  return note;
};
export const showTestReminder = () =>
  show(t('Так выглядит напоминание'), { body: t('Сегодня 15:00 · ООО «Пример» — позвонить и договориться о встрече') });

// таймер: раз в 30 секунд сверяет загруженные задачи с часами; одна и та же задача (тот же срок) — одно напоминание.
// Несколько вкладок: отметки общие (localStorage), а одинаковый tag браузер всё равно показывает один раз.
export function useTaskReminders({ tasks, userId, onOpenTask, onOpenTasks }) {
  // включили или сменили время сводки — проверяем сразу, не дожидаясь следующих 30 секунд
  const { on, morning } = useReminderSettings(userId);
  const tick = useEffectEvent(() => {
    const settings = read(userId);
    if (!userId || !settings.on || permission() !== 'granted') return;
    const now = new Date(),
      seen = { ...settings.seen },
      patch = {};
    for (const task of dueTasks(tasks, userId, now)) {
      if (seen[task.id] === task.due_at) continue;
      seen[task.id] = task.due_at;
      const where = task.deal_name || task.contact_name || task.company_name;
      show(
        task.title || task.task_type || t('Задача'),
        { body: [clock(parse(task.due_at)), where].filter(Boolean).join(' · '), tag: `task-${task.id}` },
        () => onOpenTask(task),
      );
    }
    // отметки не копим: срок вышел из окна — задача сама больше не напомнит (список задач тут не годится: он ещё грузится)
    for (const [id, due] of Object.entries(seen)) if (!(now - parse(due) < WINDOW_MS)) delete seen[id];
    if (JSON.stringify(seen) !== JSON.stringify(settings.seen)) patch.seen = seen;

    const today = dayKey(now),
      [hour, minute] = settings.morning.split(':').map(Number);
    if (settings.summary !== today && now >= new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute)) {
      // пустой список ещё может грузиться: сводку отмечаем показанной, только когда задачи уже есть
      const counts = daySummary(tasks, userId, now);
      if (counts.today || counts.overdue) {
        show(t('Задачи на сегодня'), { body: summaryText(counts), tag: `summary-${today}` }, onOpenTasks);
        patch.summary = today;
      } else if (tasks.length) patch.summary = today;
    }
    if (Object.keys(patch).length) saveReminders(userId, patch);
  });
  useEffect(() => {
    tick();
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [tasks, userId, on, morning]);
}
