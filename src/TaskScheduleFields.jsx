import { t } from './i18n.js';
import './task-schedule.css';
import DateField from './DateField.jsx';
import TimeField from './TimeField.jsx';

const pad2 = number => String(number).padStart(2, '0');

// «ЧЧ:ММ» → минуты от полуночи; нечитаемое время считается полуночью
function minutes(time) {
  const [hh, mm] = String(time || '')
    .split(':')
    .map(Number);
  if (!Number.isInteger(hh) || !Number.isInteger(mm)) return 0;
  return hh * 60 + mm;
}
function clock(total) {
  return `${pad2(Math.floor(total / 60) % 24)}:${pad2(total % 60)}`;
}

export default function TaskScheduleFields({ form, set }) {
  const date = form.due_at?.slice(0, 10) || '';
  const start = form.due_at?.slice(11, 16) || '12:00';
  const end = clock(minutes(start) + (Number(form.duration_minutes) || 0));
  return (
    <div className="task-schedule-fields">
      <label>
        {t('Дата задачи')}
        <DateField
          required
          value={date}
          ariaLabel={t('Дата задачи')}
          onChange={value => set('due_at', value ? `${value}T${start}` : '')}
        />
      </label>
      <label className="task-all-day">
        <input
          className="check"
          type="checkbox"
          checked={!!form.all_day}
          onChange={event => set('all_day', event.target.checked)}
        />{' '}
        {t('Весь день')}
      </label>
      {!form.all_day && (
        <div className="task-time-range">
          <label>
            {t('С')}
            <TimeField
              required
              value={start}
              ariaLabel={t('Время с')}
              onChange={value => set('due_at', `${date}T${value}`)}
            />
          </label>
          <span>—</span>
          <label>
            {t('До')}
            <TimeField
              required
              value={end}
              min={start}
              ariaLabel={t('Время до')}
              onChange={value => set('duration_minutes', Math.max(0, minutes(value) - minutes(start)))}
            />
          </label>
        </div>
      )}
    </div>
  );
}
