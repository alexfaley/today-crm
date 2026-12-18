import { t } from './i18n.js';
import { useState } from 'react';
import { Bell, BellOff, Close } from './icons.jsx';
import Select from './Select.jsx';
import {
  MORNING_TIMES,
  enableReminders,
  permission,
  saveReminders,
  showTestReminder,
  useReminderSettings,
} from './reminders.js';
import './reminders.css';

const blockedText = t(
  'Браузер запретил уведомления для этого сайта. Разрешите их в настройках сайта — значок слева от адреса — и обновите страницу.',
);

// Карточка «Напоминания о задачах» в общих настройках: включить, время утренней сводки, проверка
export function ReminderSettings({ userId }) {
  const settings = useReminderSettings(userId);
  const [state, setState] = useState(permission);
  const on = settings.on && state === 'granted';
  const enable = async () => setState(await enableReminders(userId));
  return (
    <section className="settings-card reminder-card">
      <div className="settings-card-title">
        <h2>{t('Напоминания о задачах')}</h2>
        <p>
          {t(
            'В срок задачи браузер покажет уведомление, утром — сводку: сколько задач на сегодня и сколько просрочено. Напоминания приходят, пока CRM открыта хотя бы в одной вкладке, и только вам — по вашим задачам.',
          )}
        </p>
      </div>
      {state === 'unsupported' ? (
        <p className="reminder-note">{t('Этот браузер не умеет показывать уведомления.')}</p>
      ) : state === 'denied' ? (
        <p className="reminder-note">{blockedText}</p>
      ) : (
        <>
          <div className="settings-form-row">
            <span>{t('В этом браузере')}</span>
            <span className="reminder-switch">
              <span className={'reminder-state' + (on ? ' on' : '')}>
                {on ? <Bell size="sm" /> : <BellOff size="sm" />}
                {on ? t('Включены') : t('Выключены')}
              </span>
              {on ? (
                <button type="button" className="btn" onClick={() => saveReminders(userId, { on: false })}>
                  {t('Выключить')}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={enable}>
                  {t('Включить')}
                </button>
              )}
            </span>
          </div>
          {on && (
            <>
              <div className="settings-form-row">
                <span>{t('Утренняя сводка')}</span>
                <Select
                  aria-label={t('Время утренней сводки')}
                  className="field reminder-time"
                  value={settings.morning}
                  onChange={event => saveReminders(userId, { morning: event.target.value, summary: '' })}
                >
                  {MORNING_TIMES.map(time => (
                    <option key={time} value={time}>
                      {t('в')} {time}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="settings-form-row">
                <span>{t('Проверка')}</span>
                <button type="button" className="btn" onClick={showTestReminder}>
                  {t('Показать пример')}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

// Предложение на странице задач — один раз, пока сотрудник не включил напоминания и не отказался
export function ReminderOffer({ userId }) {
  const settings = useReminderSettings(userId);
  if (settings.on || settings.offered || permission() !== 'default') return null;
  return (
    <div className="reminder-offer" role="region" aria-label={t('Напоминания о задачах')}>
      <Bell size="sm" />
      <span>{t('Напоминать о задачах уведомлением браузера в срок и утром — сводкой на день?')}</span>
      <button type="button" className="btn btn-primary btn-sm" onClick={() => enableReminders(userId)}>
        {t('Включить')}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-icon btn-sm"
        aria-label={t('Не сейчас')}
        title={t('Не сейчас. Включить можно в настройках')}
        onClick={() => saveReminders(userId, { offered: true })}
      >
        <Close size="sm" />
      </button>
    </div>
  );
}
