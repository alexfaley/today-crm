import { t } from './i18n.js';
import React, { useEffect, useRef, useState } from 'react';
import { Attach, Close } from './icons.jsx';
import './deal-composer.css';

const allModes = [
  ['task', t('Задача')],
  ['note', t('Примечание')],
  ['ping', t('Пинг')],
  ['meeting', t('Встреча')],
  ['kp', t('КП')],
  ['call', t('Звонок')],
  ['email', t('Письмо')],
  ['message', t('Сообщение')],
];
// today CRM: «Пинг», «Встреча» и «КП» — та же форма задачи, тип уже выбран
// значения — типы задач в базе (по-русски), подписи переводятся при показе
const presetTypes = { ping: 'пинг', meeting: 'Встреча', kp: 'КП' };
// эти типы выбираются только вкладками, в списке типа у «Задачи» их нет
const presetValues = Object.values(presetTypes);
// вид записи по ключу вкладки: какое право маршрута нужно (composerKinds в access.js)
const kindOf = key => (key === 'note' ? 'note' : key === 'task' || key in presetTypes ? 'task' : 'communication');
// подсказки коммуникаций: это запись о случившемся, клиенту ничего не уходит
const placeholders = {
  note: t('Написать примечание…'),
  call: t('Результат звонка'),
  email: t('Что было в письме'),
  message: t('Что решили в переписке'),
  task: t('Что нужно сделать?'),
};
import { taskTypes, textOptionalTypes } from './task-types.js';
import DueTimePicker from './DueTimePicker.jsx';
import { ownerDayTasks } from './owner-day-tasks.js';
import { PickMenu } from './PickMenu.jsx';
import ImportantToggle from './ImportantToggle.jsx';
import { RichInput } from './RichText.jsx';
import ChecklistDraft, { ChecklistButton, useChecklistDraft } from './ChecklistDraft.jsx';
import { assignable } from './access.js';
import { useMedia } from './phone.js';

// меню выбора с поиском — общий компонент src/PickMenu.jsx
export { PickMenu };

const pad = n => String(n).padStart(2, '0');
const dateKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const shiftDays = days => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return dateKey(d);
};
const MAX_FILE = 15 * 1024 * 1024;

export default function DealComposer({
  note,
  setNote,
  onAddNote,
  onAddCommunication,
  onCreateTask,
  users = [],
  defaultOwnerId,
  openTaskSignal = 0,
  onError,
  folded = false,
  foldDraft = false,
  onUnfold,
  onFold,
  onActiveChange,
  onSubmitStart,
  // кнопка «Чек-лист»: пункты видит и ставит только роль с see.notes (сервер иначе ответит 403)
  checklistAllowed = true,
  // какие виды записи открыты по правам (composerKinds): примечание, задача, коммуникации; по умолчанию все
  kinds = { note: true, task: true, communication: true },
}) {
  // только открытые виды; открытая форма начинается с примечания, если оно есть, иначе с первого открытого вида
  const modes = allModes.filter(([key]) => kinds[kindOf(key)]);
  const [mode, setMode] = useState(() => (kinds.note ? 'note' : modes[0]?.[0] || 'note')),
    [direction, setDirection] = useState('outgoing'),
    [subject, setSubject] = useState(''),
    [body, setBody] = useState(''),
    [busy, setBusy] = useState(false),
    [tabsTools, setTabsTools] = useState(null);
  const [important, setImportant] = useState(false),
    [taskText, setTaskText] = useState(''),
    [taskDate, setTaskDate] = useState(shiftDays(1)),
    [taskTime, setTaskTime] = useState(''),
    [taskOwner, setTaskOwner] = useState(defaultOwnerId || ''),
    [taskType, setTaskType] = useState('Связаться'),
    [files, setFiles] = useState([]);
  const checklist = useChecklistDraft();
  // узкое окно (до 760 px) — прежняя раскладка: скрепка в углу поля, под полем «×» и широкая кнопка отправки
  const narrow = useMedia('(max-width: 760px)');
  const fileInput = useRef(null),
    textRef = useRef(null),
    formRef = useRef(null);
  const dayTasks = React.useCallback(day => ownerDayTasks(taskOwner, day), [taskOwner]);
  useEffect(() => {
    if (openTaskSignal) {
      setMode('task');
      setTimeout(() => textRef.current?.focus({ preventScroll: true }), 0);
    }
  }, [openTaskSignal]);
  useEffect(() => {
    if (defaultOwnerId) setTaskOwner(owner => owner || defaultOwnerId);
  }, [defaultOwnerId]);
  const content = mode === 'note' ? note : mode === 'task' ? taskText : body;
  // примечание можно отправить из одних файлов, без текста; «Пинг» и «КП» — без текста
  // остальным задачам и записи о звонке нужен текст
  const textOptional = mode === 'task' && textOptionalTypes.includes(taskType);
  const canSend = !!content.trim() || textOptional || (mode === 'note' && files.length > 0);
  const activeTab =
    mode === 'task' ? Object.keys(presetTypes).find(key => presetTypes[key] === taskType) || 'task' : mode;
  const addFiles = list => {
    const next = [...files];
    for (const file of list) {
      if (!file.size || file.size > MAX_FILE) {
        onError(new Error(t('Файл «{0}» пустой или больше 15 МБ', { 0: file.name || t('скриншот') })));
        continue;
      }
      if (next.length >= 10) {
        onError(new Error(t('Не больше 10 файлов к одной записи')));
        break;
      }
      next.push(file);
    }
    setFiles(next);
  };
  const resetTask = () => {
    setImportant(false);
    setTaskText('');
    checklist.reset();
    setFiles([]);
    setTaskTime('');
    setTaskDate(shiftDays(1));
  };
  // нажали «Поставить» / «Добавить» без текста — поле розовое с подсказкой «Обязательное поле»
  const [tried, setTried] = useState(false);
  useEffect(() => {
    setTried(false);
  }, [mode]);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!canSend) return setTried(true);
    setTried(false);
    setBusy(true);
    onSubmitStart?.();
    try {
      if (mode === 'note') {
        await onAddNote(files);
        setFiles([]);
      } else if (mode === 'task') {
        const [y, m, d] = taskDate.split('-').map(Number),
          local = new Date(y, m - 1, d);
        const allDay = !taskTime;
        if (allDay) local.setHours(23, 59, 0, 0);
        else {
          const [h, min] = taskTime.split(':').map(Number);
          local.setHours(h, min, 0, 0);
        }
        await onCreateTask(
          {
            title: taskText.trim(),
            task_type: taskType,
            owner_id: Number(taskOwner) || undefined,
            due_at: local.toISOString(),
            all_day: allDay,
            duration_minutes: 0,
            important,
            ...(checklist.current().length ? { checklist: checklist.current() } : {}),
          },
          files,
        );
        resetTask();
      } else {
        await onAddCommunication(
          {
            kind: mode,
            direction,
            subject: mode === 'email' ? subject.trim() : '',
            body: body.trim(),
            important,
          },
          files,
        );
        setFiles([]);
        setBody('');
        setSubject('');
        setImportant(false);
      }
      onFold?.(); // запись ушла — пустая форма снова строкой
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  }
  // на телефоне форма сворачивается и с начатым текстом — он виден в строке
  const isFolded = folded && (foldDraft || (!content.trim() && files.length === 0));
  const draft = content.trim().replace(/\s+/g, ' ');
  const [moving, setMoving] = useState(false),
    wasFolded = useRef(isFolded);
  useEffect(() => {
    if (wasFolded.current === isFolded) return;
    wasFolded.current = isFolded;
    setMoving(true);
    if (isFolded && formRef.current?.contains(document.activeElement)) document.activeElement.blur();
    const done = setTimeout(() => {
      setMoving(false);
      // обрезанную на время анимации форму браузер мог прокрутить к полю ввода — возвращаем вкладки на место
      formRef.current?.querySelector('.deal-compose-body')?.scrollTo(0, 0);
    }, 320); // чуть дольше анимации (0,24 с)
    return () => clearTimeout(done);
  }, [isFolded]);
  const activeLabel = modes.find(([key]) => key === activeTab)?.[1] || t('Примечание');
  // вид записи: вкладка формы или пункт меню у ссылки свёрнутой строки
  // начатый текст переезжает в новый вид записи: набрали примечание, ткнули «Задача» —
  // текст уже в поле задачи; в прежнем виде поле становится пустым, чтобы текст не задвоился
  const fieldOf = m => (m === 'note' ? [note, setNote] : m === 'task' ? [taskText, setTaskText] : [body, setBody]);
  const switchMode = key => {
    if (key !== activeTab) setImportant(false);
    const target = presetTypes[key] || key === 'task' ? 'task' : key;
    if (target !== mode && content.trim()) {
      const [, setFrom] = fieldOf(mode),
        [, setTo] = fieldOf(target);
      setFrom('');
      setTo(content);
    }
    if (presetTypes[key]) {
      setMode('task');
      setTaskType(presetTypes[key]);
    } else {
      setMode(key);
      if (key === 'task' && Object.values(presetTypes).includes(taskType)) setTaskType('Связаться');
    }
  };
  const unfold = () => {
    setTypeMenu(false);
    onUnfold?.();
    setTimeout(() => textRef.current?.focus({ preventScroll: true }), 0);
  };
  // ссылка в строке («Примечание», «Задача») открывает меню видов записи; выбрали — форма раскрывается в этом виде
  const [typeMenu, setTypeMenu] = useState(false);
  // пустая раскрытая форма сворачивается щелчком мимо неё и Esc; меню видов закрывается так же
  // пункты чек-листа держат форму открытой: у «Пинга», «Встречи» и «КП» текста может не быть
  const draftItems = mode === 'task' && checklist.on ? checklist.items.length : 0;
  const empty = !content.trim() && files.length === 0 && draftItems === 0;
  useEffect(() => {
    if (isFolded && !typeMenu) return undefined;
    const away = event => {
      if (formRef.current?.contains(event.target)) return;
      setTypeMenu(false);
      if (!isFolded && empty) onFold?.();
    };
    const esc = event => {
      if (event.key !== 'Escape') return;
      if (typeMenu) return setTypeMenu(false);
      if (!isFolded && empty && formRef.current?.contains(document.activeElement)) onFold?.();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [isFolded, typeMenu, empty, onFold]);
  // курсор в поле текста, начат текст или выбраны файлы — лента сворачивает открытые задачи в полоску (в момент установки курсора, без ожидания первой буквы);
  // запись ушла и форма опустела — задачи снова
  // видны, в том числе только что поставленная
  const [textFocused, setTextFocused] = useState(false);
  const active = !isFolded && (textFocused || !!content.trim() || files.length > 0 || draftItems > 0);
  useEffect(() => onActiveChange?.(active), [active, onActiveChange]);
  const attach = (
    <button
      type="button"
      className="task-attach-inline has-tip tip-end"
      data-tip={t('Прикрепить файл или скриншот')}
      aria-label={t('Прикрепить файл или скриншот (можно вставить Cmd+V)')}
      onClick={() => fileInput.current?.click()}
    >
      <Attach size="md" />
    </button>
  );
  const send = className => (
    <button className={className} disabled={busy}>
      {busy ? t('Сохраняем…') : mode === 'note' ? t('Добавить') : mode === 'task' ? t('Поставить') : t('Записать')}
    </button>
  );
  // «×» задачи: в строке вкладок, край значка на правом краю поля (подсказка — по правому краю, иначе уходит
  // за окно); в узком окне — под полем слева от кнопки
  const cancel = tip =>
    mode === 'task' && (
      <button
        type="button"
        className={'task-cancel-icon btn btn-icon has-tip' + tip}
        data-tip={t('Отменить')}
        aria-label={t('Отменить задачу')}
        onClick={() => {
          resetTask();
          setMode('note');
        }}
      >
        <Close size="md" />
      </button>
    );
  return (
    <form
      ref={formRef}
      className={
        'note-compose deal-compose' +
        (mode === 'task' ? ' is-task' : '') +
        (isFolded ? ' is-folded' : '') +
        (moving ? ' is-moving' : '')
      }
      onSubmit={submit}
      // курсор встал в поле текста — задачи в полоску; кнопки формы (срок, кому, тип) их не раскрывают,
      // раскрывает уход фокуса из формы
      onFocus={event => event.target === textRef.current && setTextFocused(true)}
      onBlur={event => !formRef.current?.contains(event.relatedTarget) && setTextFocused(false)}
    >
      <div className="deal-compose-line-row">
        <div className="deal-compose-line-clip">
          <div className="deal-compose-line" aria-hidden={!isFolded}>
            <button
              type="button"
              className="deal-compose-line-type"
              tabIndex={isFolded ? 0 : -1}
              aria-haspopup="menu"
              aria-expanded={typeMenu}
              title={t('Выбрать вид записи')}
              onClick={() => setTypeMenu(open => !open)}
            >
              {activeLabel}
            </button>
            <button type="button" className="deal-compose-line-text" tabIndex={isFolded ? 0 : -1} onClick={unfold}>
              {draft ? `: ${draft}` : t(': введите текст')}
            </button>
          </div>
        </div>
      </div>
      {isFolded && typeMenu && (
        <div className="deal-compose-type-menu menu-panel" role="menu" aria-label={t('Вид записи')}>
          {modes.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="menuitemradio"
              aria-checked={key === activeTab}
              className={key === activeTab ? 'selected' : ''}
              onClick={() => {
                switchMode(key);
                unfold();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="deal-compose-fold" inert={isFolded || undefined}>
        <div className="deal-compose-body">
          {/* строка вкладок: «×» задачи — в её правом конце, край значка на правом краю поля */}
          <div className="deal-compose-tabs">
            <div className="deal-compose-modes" role="tablist" aria-label={t('Тип записи')}>
              {modes.map(([key, label]) => {
                const isTask = key === 'task' || !!presetTypes[key];
                return (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === key}
                    className={
                      (activeTab === key ? 'active ' : '') +
                      (key === 'task' ? 'mode-task' : isTask ? 'mode-preset' : '')
                    }
                    key={key}
                    onClick={() => {
                      switchMode(key);
                      if (isTask) setTimeout(() => textRef.current?.focus({ preventScroll: true }), 0);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            {!narrow && mode === 'note' && <div className="deal-compose-tabs-tools" ref={setTabsTools} />}
            {!narrow && cancel(' tip-end')}
          </div>
          <div className="deal-compose-entry">
            <RichInput
              inputRef={textRef}
              // нижняя строка в рамке поля: скрепка, затем кнопка отправки;
              // в узком окне — прежняя раскладка: скрепка в углу поля, кнопка и «×» под полем
              inputAddon={narrow ? attach : null}
              footer={
                narrow ? null : (
                  <>
                    {attach}
                    {send('btn btn-primary btn-sm')}
                  </>
                )
              }
              toolbarLead={
                mode === 'task' ? (
                  <div className="task-inline-meta">
                    <DueTimePicker
                      date={taskDate}
                      time={taskTime}
                      taskType={taskType}
                      dayTasks={dayTasks}
                      size="sm"
                      onChange={({ date, time }) => {
                        setTaskDate(date);
                        setTaskTime(time);
                      }}
                    />
                    {/* «для + исполнитель» и «: + тип» — группами: внутри плотно, между группами воздух */}
                    <div className="meta-group">
                      <span>{t('для')}</span>
                      <PickMenu
                        label={t('Кому задача')}
                        className="pick-owner"
                        value={taskOwner}
                        options={assignable(users, taskOwner).map(user => ({ value: user.id, label: user.name }))}
                        onChange={setTaskOwner}
                      />
                    </div>
                    <div className="meta-group">
                      <span>:</span>
                      <PickMenu
                        label={t('Тип задачи')}
                        className="pick-type"
                        value={taskType}
                        options={taskTypes
                          .filter(type => type === taskType || !presetValues.includes(type))
                          .map(type => ({ value: type, label: t(type) }))}
                        onChange={setTaskType}
                      />
                    </div>
                  </div>
                ) : mode !== 'note' ? (
                  // звонок, письмо, сообщение: направление и тема в строке кнопок оформления, отдельной строки над полем нет
                  <div className="task-inline-meta compose-comms-meta">
                    <PickMenu
                      label={t('Направление коммуникации')}
                      className="pick-direction"
                      value={direction}
                      options={[
                        { value: 'outgoing', label: t('Исходящее') },
                        { value: 'incoming', label: t('Входящее') },
                      ]}
                      onChange={setDirection}
                    />
                    {mode === 'email' && (
                      <input
                        className="field compose-subject"
                        aria-label={t('Тема письма')}
                        placeholder={t('Тема')}
                        maxLength={255}
                        value={subject}
                        onChange={event => setSubject(event.target.value)}
                      />
                    )}
                  </div>
                ) : null
              }
              toolbarHost={!narrow && mode === 'note' ? tabsTools : null}
              toolbarExtra={
                mode === 'task' ? (
                  <>
                    {checklistAllowed && (
                      <ChecklistButton on={checklist.on} onToggle={() => checklist.toggle(taskText, setTaskText)} />
                    )}
                    <ImportantToggle value={important} onChange={setImportant} size="sm" />
                  </>
                ) : mode !== 'note' ? (
                  <ImportantToggle
                    value={important}
                    onChange={setImportant}
                    size="sm"
                    label={t('Важное')}
                    hint={t('Важная запись: в ленте сделки на розовой подложке')}
                  />
                ) : null
              }
              list={mode !== 'task'}
              below={
                mode === 'task' && checklist.on ? (
                  <ChecklistDraft
                    items={checklist.items}
                    onChange={checklist.setItems}
                    onSubmit={() => formRef.current?.requestSubmit()}
                  />
                ) : null
              }
              value={content}
              ariaLabel={
                mode === 'note'
                  ? t('Написать примечание')
                  : mode === 'task'
                    ? t('Что нужно сделать')
                    : t('Содержание коммуникации')
              }
              // без текста запись не уходит (у примечания хватит и файла): после нажатия — розовая подсказка
              missing={tried && !canSend}
              placeholder={
                tried && !canSend ? t('Обязательное поле') : textOptional ? t('Можно без текста') : placeholders[mode]
              }
              onChange={value =>
                mode === 'note' ? setNote(value) : mode === 'task' ? setTaskText(value) : setBody(value)
              }
              onSubmit={() => formRef.current?.requestSubmit()}
              onPasteFiles={list =>
                addFiles(
                  list.map(file =>
                    file.name && file.name !== 'image.png'
                      ? file
                      : new File(
                          [file],
                          t('скриншот-{0}.png', { 0: new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-') }),
                          {
                            type: file.type || 'image/png',
                          },
                        ),
                  ),
                )
              }
            />
            {narrow && send('btn btn-primary')}
            {narrow && cancel('')}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={event => {
                addFiles([...event.target.files]);
                event.target.value = '';
              }}
            />
          </div>
          {files.length > 0 && (
            <div className="task-files">
              {files.map((file, index) => (
                <span key={index}>
                  <Attach size="xs" />
                  {file.name}
                  <button
                    type="button"
                    aria-label={t('Убрать {0}', { 0: file.name })}
                    onClick={() => setFiles(files.filter((_, i) => i !== index))}
                  >
                    <Close size="xs" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </form>
  );
}
