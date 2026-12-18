// today CRM, телефон: «Мой день» — первый экран у сотрудника с правом reports.day. Шапка и строка поиска как у «Моих задач», под ними тот же «Мой день»,
// что на компьютере (ReportDay.jsx, режим phone): строка итога и очередь дел вкладками. Только свой день и только
// сегодня; «Команды», часов, периода и выбора воронок нет — день считается по всем воронкам сотрудника.
import { t } from './i18n.js';
import { Add } from './icons.jsx';
import { FindBar, MobileTop } from './MobileParts.jsx';
import DayTab from './ReportDay.jsx';

export default function MobileDay({
  api,
  auth,
  users,
  pipelineIds,
  revision,
  onMenu,
  onSearch,
  onNewTask,
  onOpenDeal,
  onOpenEntity,
  onOpenInbox,
  onError,
}) {
  return (
    <div className="m-screen m-day">
      <MobileTop title={t('Мой день')} onMenu={onMenu}>
        {onNewTask && (
          <button type="button" className="m-icon m-icon-line" aria-label={t('Новая задача')} onClick={onNewTask}>
            <Add size="md" />
          </button>
        )}
      </MobileTop>
      <FindBar onOpen={onSearch} />
      <DayTab
        phone
        api={api}
        auth={auth}
        users={users}
        pipelineIds={pipelineIds}
        onDeal={onOpenDeal}
        onEntity={onOpenEntity}
        onOpenInbox={onOpenInbox}
        onError={onError}
        revision={revision}
      />
    </div>
  );
}
