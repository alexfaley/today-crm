import { quiet } from './quiet.js';
import { money } from './money.js';
import { t as tr, intlLocale, tn } from './i18n.js';
import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import DemoNotice from './DemoNotice.jsx';
import { createRoot } from 'react-dom/client';
import {
  Board,
  Chat,
  Bell,
  Task,
  People,
  Settings,
  Search,
  Sliders,
  Add,
  Close,
  Menu,
  Copy,
  Download,
  Upload,
  List,
  Columns,
  Calendar,
  More,
  Layout,
  SelectMode,
  Report,
  Logout,
  Important,
  Sun,
} from './icons.jsx';
import DealFilter, { emptyDealFilter } from './DealFilter.jsx';
import DealTable from './DealTable.jsx';
import DealBulkActions from './DealBulkActions.jsx';
import DealCard from './DealCard.jsx';
import { useNewTabMenu } from './NewTabMenu.jsx';
import QuickDealForm from './QuickDealForm.jsx';
import { entityNoun } from './entity-noun.js';
import EntityFilter, { emptyEntityFilter } from './EntityFilter.jsx';
import todayLogo from './assets/today-favicon.svg';
import { useBoardDrag, positionBetween } from './board-drag.js';
import { dealParams } from './deal-query.js';
import { useDealBoard, BOARD_PAGE } from './deal-data.js';
import SearchSuggest from './SearchSuggest.jsx';
import './tokens.css';
import './ui.css';
import './tooltip.css';
import './style.css';
import './deal-list.css';
import TaskFilter from './TaskFilter.jsx';
import { emptyTaskFilter, myTaskFilter, taskFilterCount, taskFilterChips, taskNoun } from './task-filter.js';
import { dealFilterChips } from './deal-filter-chips.js';
import { useAllStages } from './all-stages.js';
import { loadTagColors } from './tag-colors.js';
import { flashDeal, restoreDealsScroll, snapshotDealsScroll } from './scroll-memory.js';

// Подсказки и анимация графиков не нужны до первого кадра: отдельный файл сразу после старта. Графики, уже
// показанные к этому моменту, он находит сам (просматривает страницу при установке).
import('./chart-motion.js').then(m => m.installChartMotion());
import { taskTypes } from './task-types.js';
import LossReasonDialog from './LossReasonPicker.jsx';
import { defaultDealCardFields } from './deal-card-layout.js';
import GlobalSearch from './GlobalSearch.jsx';
import PipelinePicker from './PipelinePicker.jsx';
import PipelineMenu from './PipelineMenu.jsx';
import TasksMenu, { noTaskDealsFilter, tasksMenuHref } from './TasksMenu.jsx';
import { plainClick } from './DealLink.jsx';
import SectionMenu from './SectionMenu.jsx';
import { reportTabs, reportsInMenu, storedReportTab } from './report-tabs.js';
import { settingsSections } from './settings-sections.js';
import { readRecent, rememberRecent } from './recent.js';
import { parseRoute, pathForView, pathForDeal, pathForEntity } from './route.js';
import { appBase, appPath } from './app-base.js';
import './demo.css';
import './required-hint.css';
import { installRequiredHints } from './required.js';
import UndoToast, { UNDO_EVENT } from './UndoToast.jsx';
import { api, apiPage, prefetchApi } from './api.js';
import { takePrefetched } from './prefetch.js';
import { watchDealIntent } from './deal-intent.js';
import { usePagedList } from './paged-list.js';
import { ReminderOffer } from './Reminders.jsx';
import { useTaskReminders } from './reminders.js';
import { useDismiss } from './use-dismiss.js';
import ChatDock from './ChatDock.jsx';
import { openChat } from './chat-open.js';

import Auth from './Auth.jsx';
import Modal from './Modal.jsx';
import ThemeToggle from './ThemeToggle.jsx';
import { CUSTOM_SKIN_ANCHOR, scrollToSettingsAnchor } from './settings-anchor.js';
import { forgetSkin, useSkinIcons, useSkinLogo, useSkinSecret } from './skins/skin.js';
import { installPopupBehavior } from './popup-behavior.js';

installPopupBehavior();
import { usePhone, isPhone, PHONE_HIDDEN_VIEWS } from './phone.js';
import {
  DealPage,
  Reports,
  SettingsPage,
  SearchPage,
  InboxPage,
  DialogsPage,
  EntityPage,
  EntityList,
  PipelineDesigner,
  Duplicates,
  FilesView,
  PublicLeadForm,
  InvitePage,
  TasksView,
  MobileTasks,
  MobileDay,
  MobileSearch,
  MobileDeals,
  MobileEntities,
  DealQuickPanel,
  DealSkeleton,
  DuplicateDialog,
  PipelineCopyDialog,
  DealCardLayoutEditor,
  ScreenLoading,
} from './screens.jsx';
import { DUPLICATE_ASK, sendChecked } from './duplicate-ask.js';
import { dealHint, forgetDealHints } from './deal-hints.js';
import { saveDealView, storedDealMode, storedPipeline } from './deal-view-prefs.js';
import { uploadDealFiles } from './deal-files.js';
import ColumnMore from './ColumnMore.jsx';
import { formatCount as fmtCount } from './count.js';
import { loadMyTasks, myImportantCount, myTaskCount } from './my-tasks.js';
import { useNotifications } from './use-notifications.js';
import DonateWelcome from './DonateWelcome.jsx';
import { HOVER_MENUS, canHover, useHoverMenus } from './hover-menus.js';
import { useSavedReportsSync, useSignedInSetup } from './use-signed-in.js';
import './mobile.css';
// меню выбора и календарь срока нужны многим экранам, в том числе быстрому окну на доске
import './pick-menu.css';
import { restoreTaskAnchor } from './task-anchor.js';
import { decodeFilter, encodeFilter, withQuery } from './share-url.js';
import {
  can,
  canDragDeal,
  canEditChecklist,
  canQuickPanel,
  canOpenChat,
  guestAccessText,
  homeView,
  isGuestAuth,
  mayCopyPipeline,
  mayRescheduleTask,
  ownerChoices,
  ownerPool,
  seesTeam,
  seesChats,
  canConfigureTelegram,
  viewHidden,
  writeChannels,
} from './access.js';
import { nameChannels } from './channel-brand.js';
const NO_STAGES = []; // «Все сделки»: этапы ещё не загружены
// вкладки задач, которые можно передать ссылкой
const TASK_STATES = ['open', 'overdue', 'today', 'done', 'all', 'deleted'];
// разделы, в которые сделка возвращает, если её открыли оттуда
const RETURN_VIEWS = ['tasks', 'search', 'inbox', 'reports'];

// обязательные поля: розовая подсказка вместо пузыря браузера (src/required.js)
installRequiredHints();

const dealNoun = n => tn(n, 'сделка', 'сделки', 'сделок');
const fileNoun = n => tn(n, 'файл', 'файла', 'файлов');
const day = s =>
  s
    ? new Date(s.replace(' ', 'T')).toLocaleDateString(intlLocale(), {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      })
    : '—';
function App() {
  const [auth, setAuth] = useState(null),
    [setup, setSetup] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  // названия каналов переписки из /api/me: до отрисовки экранов, которые подписывают ими окна и кнопки
  useMemo(() => nameChannels(writeChannels(auth)), [auth]);
  // телефон: своя оболочка (src/phone.js)
  const phone = usePhone();
  const skinLogo = useSkinLogo(),
    skinIcons = useSkinIcons(),
    skinSecret = useSkinSecret();
  // пасхалка скина: N-е наведение мышью на логотип показывает подсказку (Win_XP — ключ продукта)
  const [secretAt, setSecretAt] = useState(null);
  const secretHovers = useRef(0);
  // адрес ещё не разобран: до первого перехода по адресу экран загрузки, иначе на миг рисовались «Сделки» с той же
  // строкой поиска, и переход в нужный раздел стирал уже введённый текст (CI WebKit)
  const [routed, setRouted] = useState(false);
  const [view, setView] = useState('deals'),
    [pipelines, setPipelines] = useState([]),
    [pipelineGroups, setPipelineGroups] = useState([]),
    [pipelineFavorites, setPipelineFavorites] = useState([]),
    // воронка, которую копируют (окно «Копировать воронку», только администратор)
    [copyingPipeline, setCopyingPipeline] = useState(null),
    [pipeline, setPipeline] = useState(null),
    [stages, setStages] = useState([]),
    [dealRevision, setDealRevision] = useState(0),
    [users, setUsers] = useState([]),
    [groups, setGroups] = useState([]),
    [tasks, setTasks] = useState([]),
    [customFields, setCustomFields] = useState([]),
    [inboxTick, setInboxTick] = useState(0),
    [inboxId, setInboxId] = useState(null);
  const [search, setSearch] = useState(''),
    [dealFilter, setDealFilter] = useState(emptyDealFilter),
    [dealDraft, setDealDraft] = useState(null),
    [taskFilter, setTaskFilter] = useState(emptyTaskFilter),
    [entityFilter, setEntityFilter] = useState(emptyEntityFilter),
    [filterOpen, setFilterOpen] = useState(false),
    [dealId, setDealId] = useState(null),
    [deal, setDeal] = useState(null),
    [dealSkeleton, setDealSkeleton] = useState(null),
    [modal, setModal] = useState(null),
    [editing, setEditing] = useState(null),
    [note, setNote] = useState(''),
    [mobileMenu, setMobileMenu] = useState(false),
    [taskState, setTaskState] = useState('open'),
    [taskRevision, setTaskRevision] = useState(0),
    [taskTotal, setTaskTotal] = useState(0),
    [taskFacets, setTaskFacets] = useState({ types: [], authors: [] }),
    [taskMode, setTaskMode] = useState('list'),
    // при входе в календарь — последний выбранный период
    [taskPeriod, setTaskPeriod] = useState('week');
  const [dealFieldOrder, setDealFieldOrder] = useState([]),
    [dealFieldsShown, setDealFieldsShown] = useState(null);
  const [savedDealFilters, setSavedDealFilters] = useState([]),
    [activeSavedDealFilterId, setActiveSavedDealFilterId] = useState(null);
  const [dealCardFields, setDealCardFields] = useState(defaultDealCardFields),
    [dealCardShowAvatar, setDealCardShowAvatar] = useState(false),
    [cardLayoutOpen, setCardLayoutOpen] = useState(false);
  const [detailStages, setDetailStages] = useState([]);
  const [globalSearch, setGlobalSearch] = useState(null);
  const [entity, setEntity] = useState(null),
    [entityId, setEntityId] = useState(null),
    [entityKind, setEntityKind] = useState(null),
    [returnDealId, setReturnDealId] = useState(null);
  const { listMenu, setListMenu, dealMenu, setDealMenu, sectionMenu, setSectionMenu, ...hoverMenu } = useHoverMenus();
  const { leaveHoverMenu, keepHoverMenu, hoverHandlers } = hoverMenu;
  // открытая вкладка отчётов: пункт «today» горит, пока открыт «Мой день»
  const [reportTabNow, setReportTabNow] = useState(null);
  const [reportTabRequest, setReportTabRequest] = useState(null),
    [savedReports, setSavedReports] = useState([]),
    [settingsRequest, setSettingsRequest] = useState(null),
    [dealMode, setDealMode] = useState('board'),
    [columnsOpen, setColumnsOpen] = useState(false),
    [entityTotal, setEntityTotal] = useState(0),
    [entityRevision, setEntityRevision] = useState(0),
    [fileTotal, setFileTotal] = useState(0),
    [fileUploadOpen, setFileUploadOpen] = useState(false);
  const importRef = useRef(null),
    entityImportRef = useRef(null),
    routeReady = useRef(false),
    // фильтр из адреса уже поставлен — дальше адрес пишется по фильтру (ссылки с фильтрами, src/share-url.js)
    sharedReady = useRef(false),
    dealReturnContext = useRef(null);
  const [entityMenuOpen, setEntityMenuOpen] = useState(false),
    [duplicatesKind, setDuplicatesKind] = useState(null);
  const [quickAddStageId, setQuickAddStageId] = useState(null);
  // окно «Такой контакт уже есть»: форма ждёт ответа (src/duplicate-ask.js)
  const [duplicateAsk, setDuplicateAsk] = useState(null);
  // экран «Задачи» по умолчанию — мои задачи. Пока сотрудник не известен, фильтр пуст; ссылка с явным фильтром ставит
  // свой объект (по ссылке на emptyTaskFilter отличаем нетронутое от выбранного «Все менеджеры»)
  useEffect(() => {
    if (auth?.id != null) setTaskFilter(current => (current === emptyTaskFilter ? myTaskFilter(auth.id) : current));
  }, [auth?.id]);
  useEffect(() => {
    const ask = event => setDuplicateAsk(event.detail);
    window.addEventListener(DUPLICATE_ASK, ask);
    return () => window.removeEventListener(DUPLICATE_ASK, ask);
  }, []);
  const message = useCallback(e => {
    setError(e.message || String(e));
    setTimeout(() => setError(''), 5000);
  }, []);
  const [boardSel, setBoardSelIds] = useState([]),
    [boardAll, setBoardAll] = useState(null),
    [bulkMode, setBulkMode] = useState(false),
    [moreOpen, setMoreOpen] = useState(false);
  const setBoardSel = next => {
    setBoardAll(null);
    setBoardSelIds(next);
  };
  const toggleBoardSel = id => {
    // из «выбраны все» щелчок по карточке снимает её: остаются отмеченными загруженные карточки, кроме неё
    if (boardAll) {
      setBoardAll(null);
      setBoardSelIds(boardCards.map(d => d.id).filter(x => x !== id));
      return;
    }
    setBoardSelIds(current => (current.includes(id) ? current.filter(x => x !== id) : [...current, id]));
  };
  // выбор и режим массовых действий сбрасываются со сменой воронки, вида списка и раздела, но не на пути
  // «доска → сделка → назад»: вернувшись, человек видит те же отмеченные карточки
  const lastView = useRef(view);
  useEffect(() => {
    const was = lastView.current;
    lastView.current = view;
    if ((was === 'deals' && view === 'deal') || (was === 'deal' && view === 'deals')) return;
    setBoardSel([]);
    setBulkMode(false);
  }, [pipeline, dealMode, view]);
  // today CRM: при входе в «Задачи» список перечитывается — задачи, поставленные в сделке или коллегами, видны сразу
  const authId = auth?.id;
  useEffect(() => {
    if (!authId || view !== 'tasks') return;
    let live = true;
    loadMyTasks(authId)
      .then(list => {
        if (live) setTasks(list);
      })
      .catch(quiet('мои задачи для меню'));
    return () => {
      live = false;
    };
  }, [view, authId]);
  const refresh = async (pid = pipeline, skipDetail = false) => {
    if (!auth) return;
    try {
      const [pp, pg, pf, uu, gg, tt, ff] = await Promise.all([
        api('/pipelines'),
        api('/pipeline-groups'),
        api('/pipeline-favorites'),
        api('/users'),
        api('/user-groups'),
        loadMyTasks(auth.id),
        api('/custom-fields'),
      ]);
      setPipelines(pp);
      setPipelineGroups(pg);
      setPipelineFavorites(pf);
      setUsers(uu);
      setGroups(gg);
      setTasks(tt);
      setTaskRevision(value => value + 1);
      setCustomFields(ff);
      setEntityRevision(value => value + 1);
      const route = parseRoute(location.pathname, location.search),
        requested = pid || route.pipelineId || storedPipeline(auth.id),
        selected =
          pp.find(
            item => item.id === requested && (!item.archived_at || requested === pid || requested === route.pipelineId),
          )?.id ?? (pp.find(item => !item.archived_at) || pp[0])?.id;
      if (selected) {
        setPipeline(selected);
        setStages(await api('/stages?pipeline_id=' + selected));
        setDealRevision(value => value + 1);
        setInboxTick(value => value + 1);
      }
      if (dealId && !skipDetail) {
        await reloadDeal(dealId);
      }
      if (entityId && entityKind && !skipDetail) {
        setEntity(await api(`/${entityKind === 'contact' ? 'contacts' : 'companies'}/${entityId}`));
      }
    } catch (e) {
      message(e);
    }
  };
  useEffect(() => {
    (async () => {
      try {
        const status = await api('/status');
        setSetup(status.setup);
        if (!status.setup) {
          const me = await api('/me').catch(() => null);
          setAuth(me);
        }
      } catch (e) {
        message(e);
      } finally {
        setLoading(false);
      }
    })();
  }, [message]);
  const refreshAfterLogin = useEffectEvent(() => refresh());
  useEffect(() => {
    if (auth) refreshAfterLogin();
  }, [auth]);
  useEffect(() => {
    if (auth) setDealMode(storedDealMode(auth.id));
  }, [auth]);
  // цвета тегов — один раз после входа (src/tag-colors.js)
  const tagColorsOnLogin = useEffectEvent(() => {
    if (auth) loadTagColors(api);
  });
  useEffect(() => {
    tagColorsOnLogin();
  }, [auth?.id]);
  useEffect(() => {
    if (!auth) return;
    saveDealView(auth.id, pipeline, dealMode);
  }, [auth, pipeline, dealMode]);
  useEffect(() => {
    if (auth)
      Promise.all([api('/deal-field-order'), api('/deal-fields-shown')])
        .then(([order, shown]) => {
          setDealFieldOrder(order);
          setDealFieldsShown(shown);
        })
        .catch(quiet('порядок полей сделки'));
  }, [auth]);
  useEffect(() => {
    if (auth) api('/me/deal-filters').then(setSavedDealFilters).catch(message);
    else {
      setSavedDealFilters([]);
      setActiveSavedDealFilterId(null);
    }
  }, [auth, message]);
  useEffect(() => {
    if (!auth) return;
    const keydown = event => {
      // у гостя поиска нет
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !isGuestAuth(auth)) {
        event.preventDefault();
        setGlobalSearch({ section: null, query: '' });
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [auth]);
  // today CRM: в меню — только мои открытые задачи; «Удалённые» грузятся отдельно
  // число на значке — с сервера; перечитывается вместе с задачами (tasks меняется → перерисовка)
  // значки «Задач» и «Важных»: числа с сервера, перечитываются вместе с задачами (tasks меняется → перерисовка)
  const noCount = { overdue: 0, today: 0 };
  const navCount = { tasks: tasks ? myTaskCount : noCount, important: tasks ? myImportantCount : noCount };
  const { notifications, loadNotifications, donateDue, donate, updateDue } = useNotifications(auth, view);
  // приветственное окно «Вы с нами уже …» в срок напоминания; крестик — до перезагрузки страницы
  const [donateClosed, setDonateClosed] = useState(false);
  const donateLater = () =>
    api('/me/donate-reminder/seen', { method: 'POST' }).then(loadNotifications).catch(quiet('напоминание о поддержке'));
  const settingsAlerts = notifications.length + (donateDue ? 1 : 0) + (updateDue ? 1 : 0);
  // типы и авторы задач для плашек фильтра — с сервера, по всем задачам
  useEffect(() => {
    if (!auth || view !== 'tasks') return;
    let live = true;
    api('/tasks/facets')
      .then(data => live && setTaskFacets(data))
      .catch(quiet('типы и авторы задач для фильтра'));
    return () => {
      live = false;
    };
  }, [auth, view, taskRevision]);
  useEffect(() => {
    if (!auth || !pipeline) return;
    let live = true;
    api('/pipelines/' + pipeline + '/card-layout')
      .then(result => {
        if (live) {
          setDealCardFields(result.fields);
          setDealCardShowAvatar(result.show_avatar);
        }
      })
      .catch(message);
    return () => {
      live = false;
    };
  }, [auth, pipeline, message]);
  useEffect(() => {
    if (!auth || !pipeline || !['deals', 'inbox'].includes(view)) return;
    // новые заявки с сайта: перечитываем раз в 15 секунд, пока открыта доска или «Входящие»
    const timer = setInterval(() => setInboxTick(value => value + 1), 15000);
    return () => clearInterval(timer);
  }, [auth, pipeline, view]);
  // колонка «Входящие» (бывшее «Неразобранное») на доске и число новых заявок: первые 50 новых с сервера, число — по всей воронке
  // без права «Входящие» (section.inbox) колонка пустая и сервер не спрашивается: он ответил бы 403
  const inbox = usePagedList(`/inbox?pipeline_id=${pipeline}&state=pending`, {
    pageSize: 50,
    revision: inboxTick,
    enabled: !!auth && !!pipeline && can(auth, 'section.inbox'),
  });
  const navigate = (path, push = true) => {
    if (!push) return;
    const target = appBase && !path.startsWith(`${appBase}/`) ? appPath(path) : path;
    if (location.pathname + location.search !== target) window.history.pushState(null, '', target);
  };
  // карточка из запаса (курсор задержался на сделке, src/prefetch.js) открывается сразу, свежая дочитывается следом;
  // запаса нет — сразу скелет из карточки доски или строки списка (src/deal-hints.js, src/DealSkeleton.jsx), остальное
  // дописывается, когда придёт ответ. openSeq: пока грузилось, открыли другое — ответ не нужен
  const openSeq = useRef(0);
  // перечитывание сделки: применяется только ответ на последний запрос, а начало правки отбрасывает
  // всё, что запрошено до неё. Иначе поздний ответ «вне очереди» откатывает сделку назад вместе со свежей правкой
  // (e2e/deal-stale.spec.js: тег пропадал, когда старые данные приходили после нового сохранения).
  const dealSeq = useRef(0);
  const fetchDeal = async id => {
    const mine = ++dealSeq.current;
    const fresh = await api('/deals/' + id);
    return mine === dealSeq.current ? fresh : null;
  };
  const reloadDeal = async id => {
    const fresh = await fetchDeal(id);
    if (fresh) setDeal(current => (!current || current.id === fresh.id ? fresh : current));
    return fresh;
  };
  // другой сотрудник (выход и вход без перезагрузки) — подсказки прежнего не показываем даже на миг
  useEffect(() => forgetDealHints(), [auth?.id]);
  // правая кнопка по карточке доски — «Открыть в новой вкладке»; обработчик постоянный, чтобы
  // карточки (React.memo) не перерисовывались из-за него
  const [boardNewTab, boardNewTabMenu] = useNewTabMenu();
  const boardNewTabRef = useRef(boardNewTab);
  boardNewTabRef.current = boardNewTab;
  const onCardNewTab = useCallback((event, href) => boardNewTabRef.current(event, href), []);
  const openDeal = async (id, push = true) => {
    const mine = ++openSeq.current;
    // куда вернуться из сделки: доска или список сделок — то же место; «Задачи» и другие разделы — тот же раздел
    // с тем же поиском (из «Задач» с фильтром по воронке возвращало на доску воронки)
    const returnContext =
      push && view !== 'deal'
        ? view === 'deals'
          ? { mode: dealMode, pipeline, search, scroll: snapshotDealsScroll(id) }
          : RETURN_VIEWS.includes(view)
            ? { view, search, scrollY: window.scrollY }
            : null
        : undefined;
    let skeleton = false;
    try {
      // заранее начатая загрузка ещё в пути и не успела за 60 мс — тоже скелет, ответ дождёмся на открытой странице
      const pending = takePrefetched('/deals/' + id);
      const ready = await Promise.race([
        pending.then(value => ({ value })),
        new Promise(resolve => setTimeout(resolve, 60, null)),
      ]);
      const hint = ready?.value ? null : dealHint(id);
      if (hint && mine === openSeq.current) {
        skeleton = true;
        if (returnContext !== undefined) dealReturnContext.current = returnContext;
        setDealId(id);
        setDeal(null);
        setDealSkeleton(hint);
        setNote('');
        setReturnDealId(null);
        setView('deal');
        setMobileMenu(false);
        navigate(pathForDeal(id), push);
      }
      const early = ready ? ready.value : await pending;
      const item = early || (await api('/deals/' + id));
      if (mine !== openSeq.current) return;
      if (early)
        fetchDeal(id)
          .then(fresh => fresh && setDeal(current => (current?.id === id ? fresh : current)))
          .catch(() => {});
      rememberRecent(auth?.id, 'deal', id, item.name);
      if (!skeleton && returnContext !== undefined) dealReturnContext.current = returnContext;
      const stagesPath = '/stages?pipeline_id=' + item.pipeline_id;
      const itemStages =
        item.pipeline_id === pipeline ? stages : (await takePrefetched(stagesPath)) || (await api(stagesPath));
      if (mine !== openSeq.current) return;
      setDealId(id);
      setDeal(item);
      setDealSkeleton(null);
      setNote('');
      setReturnDealId(null);
      setDetailStages(itemStages);
      setView('deal');
      setMobileMenu(false);
      if (!skeleton) navigate(pathForDeal(id), push);
    } catch (e) {
      message(e);
      // скелет уже на экране, а сделка не открылась (удалена, нет доступа, нет сети) — назад, откуда пришли
      if (skeleton && mine === openSeq.current) {
        setDealSkeleton(null);
        if (push) window.history.back();
        else go('deals', false);
      }
    }
  };
  const openEntity = async (kind, id, fromDeal, push = true) => {
    openSeq.current++;
    try {
      const item = await api(`/${kind === 'contact' ? 'contacts' : 'companies'}/${id}`);
      rememberRecent(auth?.id, kind, id, item.name);
      setReturnDealId(fromDeal || null);
      setEntity(item);
      setEntityId(id);
      setEntityKind(kind);
      setDealId(null);
      setDeal(null);
      setDealSkeleton(null);
      setView('entity');
      setMobileMenu(false);
      navigate(pathForEntity(kind, id), push);
    } catch (e) {
      message(e);
    }
  };
  const go = (target, push = true) => {
    // «today»: на телефоне — свой экран «Мой день», на компьютере — вкладка «Мой день» в «Отчётах»
    if (target === 'today' && !isPhone()) {
      setReportTabRequest({ tab: 'day', at: Date.now() });
      target = 'reports';
    }
    // разделов отчётов и настроек на телефоне нет — старая ссылка ведёт на «Мои задачи»; у гостя нет задач, поиска,
    // базы и входящих — ссылка на них ведёт на «Сделки»
    const telegram = target === 'settings' && !push && location.hash === '#telegram' && canConfigureTelegram(auth);
    const hidden = viewHidden(auth, target, isPhone() && !telegram ? PHONE_HIDDEN_VIEWS : []);
    if (target === 'settings' && !push) setSettingsRequest(telegram ? { section: 'telegram' } : null);
    const view = hidden ? homeView(auth, isPhone()) : target;
    if (hidden && !push) window.history.replaceState(null, '', pathForView(view));
    dealReturnContext.current = null;
    openSeq.current++; // открытие сделки, если оно ещё грузится, отменяется
    setView(view);
    if (view === 'deals' && dealMode === 'all' && push) setDealMode(storedDealMode(auth?.id));
    setDealId(null);
    setDeal(null);
    setDealSkeleton(null);
    setEntity(null);
    setEntityId(null);
    setEntityKind(null);
    setReturnDealId(null);
    setEntityTotal(0);
    setSearch('');
    setFilterOpen(false);
    setColumnsOpen(false);
    setMobileMenu(false);
    setListMenu(false);
    setDealMenu(false);
    setSectionMenu(null);
    setEntityMenuOpen(false);
    setFileUploadOpen(false);
    setQuickAddStageId(null);
    navigate(view === 'deals' && pipeline ? `/deals?pipeline=${pipeline}` : pathForView(view), push);
  };
  // страница «Поиск» с готовым фильтром из адреса (ссылки в подсказках поиска): страница читает адрес
  // при открытии, поэтому новый ключ пересоздаёт её, даже если она уже открыта
  const [searchPageKey, setSearchPageKey] = useState(0);
  const openSearchPage = query => {
    if (viewHidden(auth, 'search')) return;
    go('search', false);
    window.history.pushState(null, '', appPath('/search') + (query ? '?' + query : ''));
    setSearchPageKey(key => key + 1);
  };
  const selectPipeline = async (id, push = true) => {
    go('deals', false);
    if (dealMode === 'all') setDealMode(storedDealMode(auth.id));
    await refresh(id);
    navigate(`/deals?pipeline=${id}`, push);
  };
  const openAllDeals = async (push = true) => {
    try {
      go('deals', false);
      setDealMode('all');
      navigate('/deals/all', push);
    } catch (e) {
      message(e);
    }
  };
  const returnFromDeal = async () => {
    const context = dealReturnContext.current;
    dealReturnContext.current = null;
    if (context?.view) {
      go(context.view);
      setSearch(context.search || '');
      // «Задачи» — примерно к той же строке (src/task-anchor.js), остальные разделы — на ту же высоту
      if (context.view === 'tasks') restoreTaskAnchor();
      else setTimeout(() => window.scrollTo(0, context.scrollY || 0), 0);
      return;
    }
    if (context?.mode === 'all' || (!context && dealMode === 'all')) await openAllDeals();
    else {
      const target = context?.pipeline || deal?.pipeline_id || pipeline;
      if (target && target !== pipeline) await selectPipeline(target);
      else go('deals');
    }
    if (context) setSearch(context.search);
    // то же место доски или списка, что в момент щелчка по карточке
    if (context?.scroll) restoreDealsScroll(context.scroll);
  };
  useEffect(() => {
    if (!auth || location.pathname.startsWith(appPath('/forms/')) || location.pathname.startsWith(appPath('/invite/')))
      return;
    const apply = () => {
      setRouted(true); // раздел ставится в этой же отрисовке: экран загрузки сменяется сразу нужным разделом
      const route = parseRoute(location.pathname, location.search);
      // ссылка с фильтром: условия, поиск и вкладка задач из адреса ставятся после перехода
      const shared = new URLSearchParams(location.search);
      sharedReady.current = false;
      const applyShared = () => {
        const q = shared.get('q') || '';
        if (route.kind === 'allDeals' || (route.kind === 'view' && route.view === 'deals')) {
          const f = decodeFilter(shared.get('f'), emptyDealFilter);
          if (f) setDealFilter(f);
          if (q) setSearch(q);
        } else if (route.kind === 'view' && route.view === 'tasks') {
          const f = decodeFilter(shared.get('f'), myTaskFilter(auth.id));
          setTaskFilter(f || myTaskFilter(auth.id));
          if (TASK_STATES.includes(shared.get('state'))) setTaskState(shared.get('state'));
          if (q) setSearch(q);
        }
        sharedReady.current = true;
      };
      // «Назад» браузера из сделки на доску — то же место, что в момент щелчка по карточке
      const back = view === 'deal' && route.kind !== 'deal' ? dealReturnContext.current : null;
      if (back) {
        dealReturnContext.current = null;
        if (back.scroll) setTimeout(() => restoreDealsScroll(back.scroll), 0);
      }
      if (route.kind === 'deal') void openDeal(route.id, false).finally(applyShared);
      else if (route.kind === 'entity') void openEntity(route.entityKind, route.id, null, false).finally(applyShared);
      else if (route.kind === 'allDeals') void openAllDeals(false).finally(applyShared);
      else if (route.kind === 'view' && route.view === 'deals' && route.pipelineId)
        void selectPipeline(route.pipelineId, false).finally(applyShared);
      else if (route.kind === 'view') {
        // на телефоне первый экран — «Мои задачи», у гостя — «Сделки»; /deals открывает сделки
        const root = location.pathname.replace(/\/+$/, '') === appPath('/').replace(/\/+$/, '');
        const home = homeView(auth, isPhone());
        if (route.view === 'deals' && root && home !== 'deals') return go(home, false);
        if (route.view === 'deals') setDealMode(storedDealMode(auth.id));
        go(route.view, false);
        applyShared();
      } else {
        setDealMode(storedDealMode(auth.id));
        go('deals', false);
      }
    };
    window.addEventListener('popstate', apply);
    if (!routeReady.current) {
      routeReady.current = true;
      apply();
    }
    return () => window.removeEventListener('popstate', apply);
  });
  // адрес = фильтр: сделки и задачи пишут условия в адрес на лету, без новых записей в истории
  // и без сервера — ссылку можно переслать коллеге; поиск пишется с паузой, а не на каждую букву
  useEffect(() => {
    if (!auth || !sharedReady.current || (view !== 'deals' && view !== 'tasks')) return undefined;
    const timer = setTimeout(() => {
      // адрес уже ушёл со списка (щелчок по сделке меняет его сразу, а view — после загрузки сделки): не трогаем,
      // иначе условия списка дописывались к адресу сделки, /deals/7?q=…
      const route = parseRoute(location.pathname, location.search);
      if (route.kind !== 'allDeals' && !(route.kind === 'view' && route.view === view)) return;
      // меняем только условия (f, q, вкладку задач): путь и воронку в адресе ведёт переход по разделам
      const params = new URLSearchParams(location.search);
      const put = (key, value) => (value ? params.set(key, value) : params.delete(key));
      if (view === 'deals') put('f', encodeFilter(dealFilter, emptyDealFilter));
      else {
        put('f', encodeFilter(taskFilter, myTaskFilter(auth.id)));
        put('state', taskState === 'open' ? '' : taskState);
      }
      put('q', search.trim());
      const rest = params.toString();
      const target = location.pathname + (rest ? '?' + rest : '');
      if (location.pathname + location.search !== target) window.history.replaceState(window.history.state, '', target);
    }, 300);
    return () => clearTimeout(timer);
  }, [auth, view, dealFilter, taskFilter, taskState, search]);
  // ask — запись контакта или компании: найденный дубль спрашивается окном (src/duplicate-ask.js)
  const save = async (path, body, method = 'POST', ask = null) => {
    try {
      const send = extra => api(path, { method, body: { ...body, ...extra } });
      const result = ask ? await sendChecked(send, ask) : await send({});
      if (ask && result === null) return null;
      setModal(null);
      setEditing(null);
      await refresh();
      return result;
    } catch (e) {
      message(e);
      return null;
    }
  };
  const updateEntity = async patch => {
    if (!entity || !entityKind) return false;
    try {
      const path = `/${entityKind === 'contact' ? 'contacts' : 'companies'}/${entity.id}`;
      const saved = await sendChecked(extra => api(path, { method: 'PATCH', body: { ...patch, ...extra } }), {
        mode: 'edit',
      });
      if (!saved) return false;
      setEntity(await api(path));
      await refresh(pipeline, true);
      return true;
    } catch (error) {
      message(error);
      return false;
    }
  };
  const updateDeal = async patch => {
    if (!deal) return false;
    try {
      dealSeq.current++; // запрошенное до правки уже устарело
      await api('/deals/' + deal.id, { method: 'PATCH', body: patch });
      const refreshed = await fetchDeal(deal.id);
      if (refreshed) setDeal(refreshed);
      if (refreshed && refreshed.pipeline_id !== deal.pipeline_id)
        setDetailStages(await api('/stages?pipeline_id=' + refreshed.pipeline_id));
      await refresh();
      return true;
    } catch (e) {
      message(e);
      return false;
    }
  };
  const moveDealToPipeline = async pipelineId => {
    try {
      const targetStages = await api('/stages?pipeline_id=' + pipelineId);
      const first = targetStages.find(item => item.kind === 'active');
      if (!first) throw new Error(tr('В новой воронке нет рабочего этапа'));
      return await updateDeal({ stage_id: first.id });
    } catch (error) {
      message(error);
      return false;
    }
  };
  const saveCustomField = async (field, entityType, id, fieldValue) => {
    try {
      // ИНН компании, который уже есть у другой, — окно «Такая компания уже есть»
      const saved = await sendChecked(
        extra =>
          api(`/custom-fields/${field.id}/values/${id}`, { method: 'PUT', body: { value: fieldValue, ...extra } }),
        { mode: 'edit' },
      );
      if (!saved) return false;
      if (entityType === 'deal') await reloadDeal(id);
      else setEntity(await api(`/${entityType === 'contact' ? 'contacts' : 'companies'}/${id}`));
      return true;
    } catch (e) {
      message(e);
      return false;
    }
  };
  const moveDeal = async (id, stageId, reason) => {
    if (!reason && stages.find(item => item.id === stageId)?.kind === 'lost') {
      const found = boardCards.find(item => item.id === id) || (deal?.id === id ? deal : null);
      setLossDrop({
        id,
        stageId,
        move: true,
        name: found?.name,
        stageName: stages.find(item => item.id === stageId)?.name,
      });
      return;
    }
    try {
      await api('/deals/' + id, {
        method: 'PATCH',
        body: reason ? { stage_id: stageId, loss_reason: reason } : { stage_id: stageId },
      });
      await refresh();
    } catch (e) {
      message(e);
    }
  };
  // today CRM: перенос мышкой — карточка встаёт ровно туда, куда её отпустили (между карточками столбца)
  // today CRM: перенос в «Закрыто и не реализовано» — сначала причина отказа (окно), без неё сделка остаётся на месте
  const [lossDrop, setLossDrop] = useState(null);
  // панель сделки справа внизу: счётчик задач на доске и в списке сделок, «Панель сделки» в задачах.
  // kind — какой счётчик нажат: просроченные, предстоящие или все задачи
  const [quickDeal, setQuickDeal] = useState(null);
  // окно чата справа встаёт на место быстрого окна: пока оно открыто, быстрое окно спрятано
  const [chatOpen, setChatOpen] = useState(false);
  // task — задача из «Моего дня»: окно подсвечивает её, а при done (кнопка «Выполнить») открывает её поле результата;
  // щелчок по строке отчёта — done=false. id=null — закрыть окно (повторный щелчок по той же строке)
  const openQuickDeal = useCallback(
    (id, kind = 'all', task = null, done = true) =>
      setQuickDeal(id == null ? null : { id, kind, task, done, at: Date.now() }),
    [],
  );
  const closeQuickDeal = useCallback(() => setQuickDeal(null), []);
  // быстрое окно живёт на своём экране: переход на другую страницу (сделка, контакт, другой раздел) закрывает его
  useEffect(() => setQuickDeal(null), [view, dealId, entityId, entityKind]);
  // зовут только обработчики окна и списка задач, в зависимостях эффектов её нет — мемоизация не нужна
  const quickChanged = () => refresh(pipeline, true);
  const quickStage = async (item, stage) => {
    if (stage.kind === 'lost') {
      setLossDrop({ id: item.id, stageId: stage.id, move: true, name: item.name, stageName: stage.name });
      return false;
    }
    try {
      await api('/deals/' + item.id, { method: 'PATCH', body: { stage_id: stage.id } });
      await refresh(pipeline, true);
      flashDeal(item.id, { stageId: stage.id });
      return true;
    } catch (error) {
      message(error);
      return false;
    }
  };
  const dropDealAt = async (id, stageId, index, reason) => {
    const deal = boardCards.find(item => item.id === id);
    if (!deal) return;
    if (deal.stage_id !== stageId && stages.find(item => item.id === stageId)?.kind === 'lost' && !reason) {
      setLossDrop({ id, stageId, index, name: deal.name, stageName: stages.find(item => item.id === stageId)?.name });
      return;
    }
    try {
      const target = board.stages[stageId] || { count: 0, items: [] };
      const column = target.items.filter(d => d.id !== id);
      // отпустили ниже загруженных карточек, а в колонке есть ещё: место считаем до следующей карточки с сервера
      if (index >= column.length && target.items.length < target.count) {
        const next = await apiPage(
          `/deals?${dealQueryString}&stage_id=${stageId}&order=board&limit=1&offset=${target.items.length}`,
        );
        column.push(...next.items.filter(d => d.id !== id));
      }
      const position = positionBetween(column, index);
      board.move(id, stageId, index, position);
      // в другой этап — этап и место одним запросом (одна отмена), внутри столбца — только место
      if (deal.stage_id !== stageId) {
        await api('/deals/' + id, {
          method: 'PATCH',
          body: { stage_id: stageId, board_position: position, ...(reason ? { loss_reason: reason } : {}) },
        });
        await refresh(pipeline, true);
      } else await api('/deals/' + id + '/position', { method: 'PUT', body: { board_position: position } });
    } catch (e) {
      message(e);
      await refresh(pipeline, true);
    }
  };
  const boardDrag = useBoardDrag({ onDrop: dropDealAt });
  // напоминания о задачах в браузере — по уже загруженным задачам, без лишних запросов к серверу
  useTaskReminders({
    tasks,
    userId: auth?.id,
    onOpenTask: task => (task.deal_id ? openDeal(task.deal_id) : go('tasks')),
    onOpenTasks: () => go('tasks'),
  });
  // стабильные обработчики для карточек доски (DealCard в React.memo): свежие функции берутся из ref
  const cardHandlers = useRef({});
  cardHandlers.current = { openDeal, toggleBoardSel };
  const pipelineRef = useRef(pipeline);
  pipelineRef.current = pipeline;
  // карточка сделки заранее: курсор задержался на сделке или по ней нажали (src/deal-intent.js, src/prefetch.js);
  // сделка из другой воронки открывается с этапами своей воронки — их тоже заранее
  useEffect(
    () =>
      watchDealIntent(id =>
        prefetchApi('/deals/' + id).then(
          deal =>
            deal && deal.pipeline_id !== pipelineRef.current && prefetchApi('/stages?pipeline_id=' + deal.pipeline_id),
        ),
      ),
    [],
  );
  const cardOpen = useCallback((...args) => cardHandlers.current.openDeal(...args), []),
    cardSelect = useCallback(id => cardHandlers.current.toggleBoardSel(id), []);
  // первый рабочий этап воронки — туда встаёт сделка из быстрого добавления
  const firstActiveStage =
    [...stages].filter(s => s.kind === 'active').sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)[0] || null;
  const quickAddDeal = async data => {
    try {
      const created = await sendChecked(extra => api('/deals/quick', { method: 'POST', body: { ...data, ...extra } }), {
        mode: 'link',
        draft: { phone: data.contact_phone, email: data.contact_email },
      });
      if (!created) return false;
      setQuickAddStageId(null);
      await refresh(pipeline, true);
      return true;
    } catch (e) {
      message(e);
      return false;
    }
  };
  // today CRM: строка «Поиск и фильтр» ищет сделки по всем полям базы (сервер), подсказки — под строкой
  const searchInputRef = useRef(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  // подсказки поиска и меню «Ещё ···» закрываются щелчком мимо (общее правило, use-dismiss.js); Esc в поиске — свой
  const topSearchRef = useRef(null),
    entityActionsRef = useRef(null);
  useDismiss(suggestOpen, () => setSuggestOpen(false), topSearchRef, { escape: false });
  useDismiss(entityMenuOpen, () => setEntityMenuOpen(false), entityActionsRef);
  // сделки на экране — с сервера по воронке, фильтру и поиску (server/deal-query.js); поиск ждёт паузы в наборе
  const [dealSearch, setDealSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDealSearch(search.trim()), search.trim() ? 250 : 0);
    return () => clearTimeout(timer);
  }, [search]);
  const dealQueryString = useMemo(
    () =>
      dealParams({ pipeline: dealMode === 'all' ? null : pipeline, filter: dealFilter, search: dealSearch }).toString(),
    [dealMode, pipeline, dealFilter, dealSearch],
  );
  const board = useDealBoard(dealQueryString, {
    per: dealMode === 'board' && !phone ? BOARD_PAGE : 0,
    revision: dealRevision,
    enabled: !!auth && view === 'deals' && (dealMode === 'all' || !!pipeline),
  });
  const boardCards = useMemo(() => Object.values(board.stages).flatMap(col => col.items), [board.stages]);
  // другой фильтр или поиск — «выбраны все» больше не про этот список
  useEffect(() => setBoardAll(null), [dealQueryString]);
  const bulkDeals = async (action, ids, payload, all) => {
    // «Копировать в» — свой маршрут с правом создавать сделки; копии чаще всего в другой воронке,
    // поэтому итог — уведомлением
    const copy = action === 'copy';
    const chosen = ids ? { ids } : { query: all.query, expected: all.count };
    try {
      const done = await api(copy ? '/deals/bulk-copy' : '/deals/bulk', {
        method: 'POST',
        body: copy ? { ...chosen, ...payload } : { action, ...chosen, ...payload },
      });
      if (copy)
        window.dispatchEvent(
          new CustomEvent(UNDO_EVENT, {
            detail: {
              label: tr('Скопировано сделок: {0}', { 0: fmtCount(done.copied) }),
              token: 'notice-' + Date.now(),
              note: true,
            },
          }),
        );
      if (!ids) setBoardAll(null);
      await refresh(pipeline, true);
      return true;
    } catch (error) {
      message(error);
      return false;
    }
  };
  // считаются только условия, отличные от фильтра по умолчанию (dateField='created' и пустые fields — не условия)
  const activeFilterCount = Object.entries(dealFilter).filter(([key, value]) =>
    key === 'dateField' || key === 'idsLabel'
      ? false
      : Array.isArray(value)
        ? value.length
        : value && typeof value === 'object'
          ? Object.values(value).some(v => v !== '' && v != null)
          : value !== '' && value != null,
  ).length;
  const activeTaskFilterCount = taskFilterCount(taskFilter, auth?.id);
  // плашки выбранных условий фильтра задач в строке поиска
  const taskChips = useMemo(
    () =>
      view !== 'tasks'
        ? []
        : taskFilterChips(taskFilter, taskState, {
            users,
            pipelines,
            types: [...new Set([...taskTypes, ...taskFacets.types])],
            authors: taskFacets.authors.map(a => [a.id, a.name || `#${a.id}`]),
            userId: auth?.id,
          }),
    [view, taskFilter, taskState, users, pipelines, taskFacets, auth?.id],
  );
  // фильтр сделок применяется на лету: выбранное в окне сразу уходит на доску и в плашки.
  // Набор текста (название, бюджет, свои поля) — через 350 мс после последней буквы; закрыли окно — сразу.
  const dealDraftTimer = useRef(null);
  const sameDealFilter = (a, b) =>
    JSON.stringify({ ...emptyDealFilter, ...a }) === JSON.stringify({ ...emptyDealFilter, ...b });
  const applyDealDraft = (next, now = false) => {
    setDealDraft(next);
    clearTimeout(dealDraftTimer.current);
    const apply = () =>
      setDealFilter(old => {
        if (sameDealFilter(old, next)) return old;
        setActiveSavedDealFilterId(null);
        return next;
      });
    if (now) apply();
    else dealDraftTimer.current = setTimeout(apply, 350);
  };
  const applyDraftOnClose = useEffectEvent(() => {
    if (dealDraftTimer.current) {
      clearTimeout(dealDraftTimer.current);
      dealDraftTimer.current = null;
      if (dealDraft) setDealFilter(old => (sameDealFilter(old, dealDraft) ? old : dealDraft));
    }
    setDealDraft(null);
  });
  useEffect(() => {
    if (!filterOpen) applyDraftOnClose();
  }, [filterOpen]);
  // плашки — по тому, что выбрано в окне (без ожидания набора текста), иначе по применённому фильтру
  const shownDealFilter = filterOpen && dealDraft ? dealDraft : dealFilter;
  // «Все сделки»: имена выбранных этапов — из этапов всех воронок (src/all-stages.js), грузятся, только когда этап выбран
  const allStages = useAllStages(
    api,
    view === 'deals' && dealMode === 'all' && !!shownDealFilter?.stageIds?.length,
    pipelines,
  );
  const chipStages = dealMode === 'all' ? allStages || NO_STAGES : stages;
  const dealChips = useMemo(
    () =>
      view !== 'deals' ? [] : dealFilterChips(shownDealFilter, { stages: chipStages, users, customFields, pipelines }),
    [view, shownDealFilter, chipStages, users, customFields, pipelines],
  );
  const searchChips = view === 'tasks' ? taskChips : dealChips;
  const removeChip = chip => {
    const next = chip.remove();
    if (view === 'tasks') {
      setTaskFilter(next.filter);
      setTaskState(next.state);
    } else if (filterOpen && dealDraft) {
      applyDealDraft(next, true); // окно открыто: условие уходит и из окна, и с доски
    } else {
      setDealFilter(next);
      setActiveSavedDealFilterId(null);
    }
  };
  // общий крестик строки поиска: текст и все условия фильтра разом
  const clearSearchAndFilter = () => {
    setSearch('');
    if (view === 'deals') {
      clearTimeout(dealDraftTimer.current);
      dealDraftTimer.current = null;
      setDealFilter(emptyDealFilter);
      setDealDraft(filterOpen ? emptyDealFilter : null);
      setActiveSavedDealFilterId(null);
    } else if (view === 'tasks') {
      setTaskFilter(myTaskFilter(auth.id));
      setTaskState('open');
    }
  };
  const activeEntityFilterCount = Object.values(entityFilter).filter(Boolean).length;
  const shownFilterCount =
    view === 'deals' ? activeFilterCount : view === 'tasks' ? activeTaskFilterCount : activeEntityFilterCount;
  const localPath = window.location.pathname.slice(appBase.length);
  const [, formToken] = /^\/forms\/([a-f0-9]{48})\/?$/.exec(localPath) ?? [];
  // приглашение гостя: страница без входа; неверный токен страница покажет как недействующий
  const inviteToken = window.location.pathname.slice(appBase.length).match(/^\/invite\/([^/]+)\/?$/)?.[1];
  const notice = useSignedInSetup(auth);
  // «Мои отчёты» в подменю «Отчёты»: читаются при открытии подменю и после «Сохранить отчёт»
  useSavedReportsSync(sectionMenu, setSavedReports);
  if (formToken)
    return (
      <React.Suspense fallback={<ScreenLoading />}>
        <PublicLeadForm api={api} token={formToken} />
      </React.Suspense>
    );
  if (inviteToken)
    return (
      <React.Suspense fallback={<ScreenLoading />}>
        <InvitePage
          token={inviteToken}
          onAuth={user => {
            // гость вошёл: адрес — корень CRM, дальше обычный экран после входа
            window.history.replaceState(null, '', appPath('/'));
            setSetup(false);
            setAuth(user);
          }}
        />
      </React.Suspense>
    );
  // /forms/… и /invite/… адрес не разбирают (эффект адреса их пропускает): там ждать нечего
  const routePending = auth && !routed && !/^\/(forms|invite)\//.test(localPath);
  if (loading || routePending) return <div className="center-load">{tr('Загружаем today CRM…')}</div>;
  if (!auth)
    return (
      <Auth
        setup={setup}
        onAuth={user => {
          setAuth(user);
          setSetup(false);
        }}
      />
    );
  // открыт сам раздел пункта меню (карточка сделки или контакта не в счёт)
  const onSection = key => (key === 'lists' ? ['contacts', 'companies', 'all', 'files'].includes(view) : view === key);
  const lastPipelineId = () => {
    const last = storedPipeline(auth.id);
    return pipelines.some(p => p.id === last) ? last : pipeline || pipelines[0]?.id;
  };
  const openLastPipeline = () => {
    const id = lastPipelineId();
    if (id) selectPipeline(id);
    else go('deals');
  };
  // «+ Новая …» в подменю: та же форма, что у кнопки «Новая …» в шапке раздела, с любого экрана
  const createFromMenu = type => {
    keepHoverMenu();
    setDealMenu(false);
    setSectionMenu(null);
    setEditing(null);
    setModal(type);
  };
  const pickTasksMenu = key => {
    if (key === 'noTasks') {
      openAllDeals();
      setDealFilter(noTaskDealsFilter);
      setActiveSavedDealFilterId(null);
      return;
    }
    setTaskMode('list');
    // «Важные задачи» — личный раздел: только мои, как счётчики на пункте «Важные»
    // обычные списки открываются на «Мои задачи», цифры вкладок сходятся со значком меню
    setTaskFilter(key === 'important' ? { ...myTaskFilter(auth.id), important: true } : myTaskFilter(auth.id));
    setTaskState(key === 'important' ? 'open' : key);
    go('tasks');
  };
  const tasksMenuCurrent =
    view !== 'tasks'
      ? null
      : taskFilter.important && taskState === 'open'
        ? 'important'
        : JSON.stringify(taskFilter) === JSON.stringify(myTaskFilter(auth.id))
          ? taskState
          : null;
  // окно фильтра сделок — общее у настольного списка и телефона
  const dealFilterPanel = view === 'deals' && filterOpen && (
    <DealFilter
      filter={dealFilter}
      draft={dealDraft}
      onDraftChange={applyDealDraft}
      canManageTags={can(auth, 'settings.pipelines')}
      api={api}
      onError={message}
      onTagsChanged={() => refresh(pipeline, true)}
      onRename={async (id, name) => {
        try {
          await api('/me/deal-filters/' + id, { method: 'PATCH', body: { name } });
          setSavedDealFilters(await api('/me/deal-filters'));
          return true;
        } catch (e) {
          message(e);
          return false;
        }
      }}
      stages={stages}
      users={users}
      pipelines={pipelines.filter(p => !p.archived_at)}
      customFields={customFields}
      facetsPipeline={dealMode === 'all' ? 'all' : pipeline}
      savedFilters={savedDealFilters}
      activeSavedFilterId={activeSavedDealFilterId}
      onApply={(next, savedId = null) => {
        clearTimeout(dealDraftTimer.current);
        dealDraftTimer.current = null;
        setDealFilter(next);
        setActiveSavedDealFilterId(savedId);
        setFilterOpen(false);
      }}
      // «Сбросить» — как общий крестик строки поиска, но окно остаётся открытым
      onReset={() => {
        clearTimeout(dealDraftTimer.current);
        dealDraftTimer.current = null;
        setDealFilter(emptyDealFilter);
        setDealDraft(emptyDealFilter);
        setActiveSavedDealFilterId(null);
        setSearch('');
      }}
      onClose={() => setFilterOpen(false)}
      onSave={async (name, draftFilter) => {
        // отбор «Из отчёта» — временная выборка, в сохранённый фильтр не идёт
        const { ids: _ids, idsLabel: _idsLabel, ...filter } = draftFilter;
        try {
          const saved = await api('/me/deal-filters', { method: 'POST', body: { name, filter } });
          setSavedDealFilters(await api('/me/deal-filters'));
          setDealFilter(filter);
          setActiveSavedDealFilterId(saved.id);
          setFilterOpen(false);
          return true;
        } catch (error) {
          message(error);
          return false;
        }
      }}
      onDelete={async id => {
        try {
          await api('/me/deal-filters/' + id, { method: 'DELETE' });
          setSavedDealFilters(items => items.filter(item => item.id !== id));
          if (activeSavedDealFilterId === id) setActiveSavedDealFilterId(null);
        } catch (error) {
          message(error);
        }
      }}
    />
  );
  // «Файлы» — с правом раздела и правом видеть файлы; иначе сервер ответил бы 403
  const canSeeFiles = can(auth, 'section.files') && can(auth, 'see.files');
  // меню гостя: «Сделки», «Отчёты» (если есть вкладка), «Настройки» с личным блоком; задач, поиска, базы нет
  const guest = isGuestAuth(auth);
  // «Новая сделка» в подменю сделок — с правом создавать; иначе сервер ответил бы 403
  const newDeal = can(auth, 'deals.create') ? () => createFromMenu('deal') : null;
  // меню «Ещё» над сделками — пункты по правам маршрутов (массовые действия — правка или удаление, импорт, выгрузка);
  // без пунктов (гость без выгрузки) кнопки нет
  const canBulk = can(auth, 'deals.edit') || can(auth, 'deals.delete');
  const boardMore =
    can(auth, 'deals.import') ||
    can(auth, 'deals.export') ||
    (dealMode === 'board' && (canBulk || can(auth, 'settings.pipelines')));
  const nav = [
    ['deals', Board, tr('Сделки')],
    ...(guest
      ? []
      : [
          ['tasks', Task, tr('Задачи')],
          // ★ Фича имени Марии Гавриловой — это её идея. Пункт «Важные» и цвет срока у «Задач»:
          // флажок и галочка малиновые, если есть просроченные, зелёные — если есть задачи на сегодня и ничего
          // не просрочено; счётчики — как на карточке сделки. Раздел личный: только мои задачи
          ['important', Important, tr('Важные')],
          // «today» — отчёт «Мой день» одним щелчком, между «Важными» и «Поиском»
          ...(can(auth, 'reports.day') ? [['today', Sun, 'today']] : []),
          ...(seesChats(auth) ? [['chats', Chat, tr('Диалоги')]] : []),
          ['lists', People, tr('База')],
        ]),
    // «Отчёты» — есть хоть одна вкладка по правам
    ...(reportsInMenu(auth) ? [['reports', Report, tr('Отчёты')]] : []),
    ['settings', Settings, tr('Настройки')],
  ];
  // адрес пункта меню: пункты — ссылки, меню
  // браузера даёт «Открыть в новой вкладке», Cmd/Ctrl-щелчок и средняя кнопка открывают раздел рядом. Адрес — тот же
  // экран, что открывает обычный щелчок: «Сделки» — последняя воронка, «Важные» — важные из «Моих задач», «База» — контакты
  const navHref = key => {
    if (key === 'deals') {
      const id = lastPipelineId();
      return id ? withQuery(pathForView('deals'), { pipeline: id }) : pathForView('deals');
    }
    if (key === 'important') return tasksMenuHref('important', auth.id);
    return pathForView(key === 'lists' ? 'contacts' : key === '__search' ? 'search' : key);
  };
  // обычный щелчок — внутри приложения; с клавишей или средней кнопкой — браузеру (новая вкладка, окно)
  const inApp = action => event => {
    if (!plainClick(event)) return;
    event.preventDefault();
    action(event);
  };
  return (
    <div className={'app-shell' + (phone ? ' is-phone' : '')}>
      {phone && mobileMenu && (
        <button className="phone-menu-scrim" aria-label={tr('Закрыть меню')} onClick={() => setMobileMenu(false)} />
      )}
      <aside className={`side ${mobileMenu ? 'show' : ''}`}>
        <button
          className="account-avatar today-brand"
          onClick={openLastPipeline}
          title={tr('К последней воронке')}
          aria-label={tr('today CRM, к последней воронке')}
          onPointerEnter={event => {
            if (!skinSecret || event.pointerType !== 'mouse') return;
            secretHovers.current += 1;
            if (secretHovers.current < skinSecret.hovers) return;
            secretHovers.current = 0;
            const rect = event.currentTarget.getBoundingClientRect();
            setSecretAt({ left: rect.right + 8, top: rect.top + 12 });
          }}
          onPointerLeave={() => setSecretAt(null)}
        >
          <img src={skinLogo || todayLogo} alt="" />
          <span>today CRM</span>
        </button>
        {secretAt && skinSecret && (
          <span className="skin-secret" role="tooltip" style={{ left: secretAt.left, top: secretAt.top }}>
            {skinSecret.text}
          </span>
        )}
        <nav>
          {/* today CRM: порядок — Сделки, Задачи, Поиск, остальное */}
          {/* телефон: поиск строкой сверху, задачи, сделки, база; отчётов и настроек нет */}
          {/* гость: без поиска; на телефоне у него остаются одни «Сделки» */}
          {(phone
            ? [
                ...(guest ? [] : [['__search']]),
                // «today» на телефоне — свой экран «Мой день», первым пунктом
                ...nav.filter(([k]) => k === 'today'),
                ...nav.filter(([k]) => k === 'tasks' || k === 'important'),
                ...nav.filter(([k]) => k === 'deals'),
                ...nav.filter(([k]) => k === 'chats' || k === 'lists'),
              ]
            : [
                ...nav.filter(([k]) => k === 'deals'),
                ...nav.filter(([k]) => k === 'tasks' || k === 'important' || k === 'today'),
                ...(guest ? [] : [['__search']]),
                ...nav.filter(([k]) => !['deals', 'tasks', 'important', 'today'].includes(k)),
              ]
          ).map(([key, Icon, label]) =>
            key === '__search' ? (
              <React.Fragment key="search">
                <a
                  href={navHref('__search')}
                  className={'nav-item global-search-nav' + (view === 'search' ? ' active' : '')}
                  // с мышью подсказку заменяет подменю по наведению (там же ⌘K): системная плашка закрывала его заголовок
                  title={canHover ? undefined : tr('Поиск (быстрый поиск — ⌘K)')}
                  {...hoverHandlers('search')}
                  aria-label={tr('Поиск')}
                  onClick={inApp(() => {
                    setMobileMenu(false);
                    go('search');
                  })}
                >
                  {skinIcons?.search ? (
                    <img className="nav-skin-icon" src={skinIcons.search} alt="" />
                  ) : (
                    <Search size="lg" />
                  )}
                  <span>{tr('Поиск')}</span>
                </a>
              </React.Fragment>
            ) : (
              <a
                key={key}
                href={navHref(key)}
                className={
                  'nav-item ' +
                  (key === 'important' ? 'nav-important ' : '') +
                  // «Важные задачи» открыты — подсвечен пункт «Важные», а не «Задачи»
                  ((
                    key === 'important'
                      ? tasksMenuCurrent === 'important'
                      : key === 'tasks'
                        ? view === 'tasks' && tasksMenuCurrent !== 'important'
                        : key === 'today' && phone
                          ? view === 'today'
                          : key === 'today' || key === 'reports'
                            ? view === 'reports' && (reportTabNow === 'day') === (key === 'today')
                            : view === key ||
                              (['deal', 'pipeline-settings', 'inbox'].includes(view) && key === 'deals') ||
                              (key === 'lists' && ['contacts', 'companies', 'all', 'entity', 'files'].includes(view))
                  )
                    ? 'active'
                    : '')
                }
                onClick={inApp(() => {
                  // раздел уже открыт: повторный щелчок открывает его подменю, ещё один — закрывает
                  if (canHover && HOVER_MENUS.includes(key) && onSection(key)) {
                    keepHoverMenu();
                    const open = key === 'deals' ? dealMenu : sectionMenu === key;
                    setListMenu(false);
                    setDealMenu(key === 'deals' && !open);
                    setSectionMenu(key !== 'deals' && !open ? key : null);
                    return;
                  }
                  if (key === 'lists' && canHover) {
                    keepHoverMenu();
                    go('contacts');
                  } else if (key === 'lists') {
                    setDealMenu(false);
                    setListMenu(!listMenu);
                  } else if (key === 'deals' && canHover) {
                    keepHoverMenu();
                    openLastPipeline();
                  } else if (key === 'deals') {
                    setListMenu(false);
                    setDealMenu(!dealMenu);
                  } else {
                    // щелчок по пункту — раздел как обычно, без вкладки, выбранной раньше в подменю
                    keepHoverMenu();
                    if (key === 'settings') setSettingsRequest(null);
                    if (key === 'reports') setReportTabRequest(null);
                    if (key === 'important') return pickTasksMenu('important');
                    if (key === 'today') return go('today');
                    if (key === 'tasks') {
                      setTaskMode('list');
                      setTaskState('open');
                      setTaskFilter(myTaskFilter(auth.id));
                    }
                    go(key);
                  }
                })}
                title={canHover && HOVER_MENUS.includes(key) ? undefined : label}
                {...(HOVER_MENUS.includes(key) ? hoverHandlers(key) : {})}
              >
                {navCount[key] ? (
                  // иконка цветом срока: малиновая — есть просроченные, зелёная — есть на сегодня
                  <i
                    className={
                      'nav-status-icon' +
                      (navCount[key].overdue > 0 ? ' is-late' : navCount[key].today > 0 ? ' is-today' : '')
                    }
                  >
                    {skinIcons?.[key] ? (
                      <img className="nav-skin-icon" src={skinIcons[key]} alt="" />
                    ) : (
                      <Icon size="lg" />
                    )}
                  </i>
                ) : skinIcons?.[key] ? (
                  <img className="nav-skin-icon" src={skinIcons[key]} alt="" />
                ) : (
                  <Icon size="lg" />
                )}
                <span>{label}</span>
                {navCount[key] && (navCount[key].overdue > 0 || navCount[key].today > 0) && (
                  <i className="nav-counters">
                    {navCount[key].overdue > 0 && (
                      <b
                        className="nav-count is-late"
                        title={key === 'important' ? tr('Важные просроченные') : tr('Просроченные')}
                      >
                        {navCount[key].overdue}
                      </b>
                    )}
                    {navCount[key].today > 0 && (
                      <b className="nav-count" title={key === 'important' ? tr('Важные на сегодня') : tr('На сегодня')}>
                        {navCount[key].today}
                      </b>
                    )}
                  </i>
                )}
                {key === 'settings' && settingsAlerts > 0 && (
                  <b className="nav-badge" title={tr('Уведомления')}>
                    {settingsAlerts}
                  </b>
                )}
              </a>
            ),
          )}
        </nav>
        {/* срок гостя внизу меню: «Гостевой доступ до 15 декабря» / «без срока» */}
        {guest && !phone && <p className="side-guest-term">{guestAccessText(auth)}</p>}
        {phone ? (
          <div className="side-phone-foot">
            <span>
              {auth.name}
              {guest && <small className="side-guest-term">{guestAccessText(auth)}</small>}
            </span>
            <button
              type="button"
              onClick={async () => {
                await api('/logout', { method: 'POST' });
                forgetSkin();
                setAuth(null);
              }}
            >
              <Logout size="md" /> {tr('Выйти')}
            </button>
          </div>
        ) : (
          <ThemeToggle
            onOpen={() => setFilterOpen(false)}
            onCustomSkin={
              guest
                ? null
                : () => {
                    setSettingsRequest({ section: 'general' });
                    go('settings');
                    scrollToSettingsAnchor(CUSTOM_SKIN_ANCHOR);
                  }
            }
          />
        )}
      </aside>
      {listMenu && (
        <>
          <button
            className="lists-scrim"
            aria-label={tr('Закрыть меню списков')}
            onClick={() => setListMenu(false)}
          ></button>
          <div className="lists-flyout">
            <h2>{tr('БАЗА')}</h2>
            <button className={view === 'contacts' ? 'selected' : ''} onClick={() => go('contacts')}>
              {tr('Контакты')}
            </button>
            <button className={view === 'companies' ? 'selected' : ''} onClick={() => go('companies')}>
              {tr('Компании')}
            </button>
            <button className={view === 'all' ? 'selected' : ''} onClick={() => go('all')}>
              {tr('Все контакты и компании')}
            </button>
            {canSeeFiles && (
              <button className={view === 'files' ? 'selected' : ''} onClick={() => go('files')}>
                {tr('Файлы')}
              </button>
            )}
          </div>
        </>
      )}
      {sectionMenu && (
        <div className="hover-menu" onMouseEnter={keepHoverMenu} onMouseLeave={leaveHoverMenu}>
          {sectionMenu === 'tasks' && (
            <TasksMenu
              userId={auth.id}
              current={tasksMenuCurrent}
              onPick={key => (key === 'new' ? createFromMenu('task') : pickTasksMenu(key))}
            />
          )}
          {sectionMenu === 'lists' && (
            <SectionMenu
              title={tr('БАЗА')}
              items={[
                { key: 'contacts', label: tr('Контакты'), href: pathForView('contacts') },
                { key: 'companies', label: tr('Компании'), href: pathForView('companies') },
                { key: 'all', label: tr('Все контакты и компании'), href: pathForView('all') },
                ...(canSeeFiles ? [{ key: 'files', label: tr('Файлы'), href: pathForView('files') }] : []),
                { key: 'new-contact', label: tr('Новый контакт'), action: true },
                { key: 'new-company', label: tr('Новая компания'), action: true },
              ]}
              current={['contacts', 'companies', 'all', 'files'].includes(view) ? view : null}
              onPick={key => (key.startsWith('new-') ? createFromMenu(key.slice(4)) : go(key))}
            />
          )}
          {sectionMenu === 'search' && (
            <SectionMenu
              title={tr('ПОИСК')}
              empty={readRecent(auth.id).length ? null : tr('Здесь появятся сделки и контакты, которые вы открывали.')}
              items={[
                // поиск всегда первым, недавнее — под ним
                { key: 'search', label: tr('Открыть поиск'), hint: '⌘K', href: pathForView('search') },
                ...readRecent(auth.id)
                  .slice(0, 5)
                  .map((item, index) => ({
                    key: `${item.kind}:${item.id}`,
                    label: item.name || `#${item.id}`,
                    hint: tr({ deal: 'сделка', contact: 'контакт', company: 'компания' }[item.kind]),
                    caption: index === 0 ? tr('НЕДАВНЕЕ') : null,
                    href: item.kind === 'deal' ? pathForDeal(item.id) : pathForEntity(item.kind, item.id),
                  })),
              ]}
              current={null}
              onPick={key => {
                setSectionMenu(null);
                if (key === 'search') return go('search');
                const [kind, id] = key.split(':');
                if (kind === 'deal') openDeal(Number(id));
                else openEntity(kind, Number(id));
              }}
            />
          )}
          {sectionMenu === 'reports' && (
            <SectionMenu
              title={tr('ОТЧЁТЫ')}
              // адрес вкладки — ссылка отчёта (?r=, src/Reports.jsx) с одной вкладкой: условия — свои сохранённые
              items={reportTabs(auth).map(([key, label]) => ({
                key,
                label,
                href: withQuery(pathForView('reports'), { r: JSON.stringify({ tab: key }) }),
              }))}
              current={view === 'reports' ? storedReportTab() : null}
              onPick={tab => {
                setReportTabRequest({ tab });
                go('reports');
              }}
              more={{
                label: tr('Мои отчёты'),
                items: savedReports.map(r => ({
                  key: r.id,
                  label: r.name,
                  hint: reportTabs(auth).find(([k]) => k === r.tab)?.[1],
                })),
                empty: tr('Здесь появятся отчёты, сохранённые кнопкой «Сохранить отчёт» на экране отчётов.'),
                onPick: id => {
                  const r = savedReports.find(x => x.id === id);
                  if (!r) return;
                  keepHoverMenu();
                  setSectionMenu(null);
                  setReportTabRequest({ tab: r.tab, filters: r.filters, id: r.id, at: Date.now() });
                  go('reports');
                },
                onRename: async (id, name) => {
                  try {
                    const fresh = await api('/me/reports/' + id, { method: 'PATCH', body: { name } });
                    setSavedReports(list =>
                      list
                        .map(r => (r.id === id ? fresh : r))
                        .sort((a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base' })),
                    );
                    return true;
                  } catch (error) {
                    message(error);
                    return false;
                  }
                },
                onDelete: async id => {
                  try {
                    await api('/me/reports/' + id, { method: 'DELETE' });
                    setSavedReports(list => list.filter(r => r.id !== id));
                  } catch (error) {
                    message(error);
                  }
                },
              }}
            />
          )}
          {sectionMenu === 'settings' && (
            <SectionMenu
              title={tr('НАСТРОЙКИ')}
              items={settingsSections(auth).map(([key, label]) => ({
                key,
                label,
                // раздел по адресу /settings#раздел (src/SettingsPage.jsx)
                href: `${pathForView('settings')}#${key}`,
                count:
                  key === 'notifications' && notifications.length
                    ? notifications.length
                    : (key === 'donate' && donateDue) || (key === 'updates' && updateDue)
                      ? 1
                      : null,
                tone: 'is-alert',
              }))}
              current={view === 'settings' ? settingsRequest?.section : null}
              onPick={section => {
                setSettingsRequest({ section });
                go('settings');
              }}
            />
          )}
        </div>
      )}
      {dealMenu && (
        <div
          className={canHover ? 'hover-menu' : undefined}
          onMouseEnter={canHover ? keepHoverMenu : undefined}
          onMouseLeave={canHover ? leaveHoverMenu : undefined}
        >
          {!canHover && (
            <button
              className="lists-scrim"
              aria-label={tr('Закрыть меню сделок')}
              onClick={() => setDealMenu(false)}
            ></button>
          )}
          <PipelineMenu
            pipelines={pipelines}
            pipelineGroups={pipelineGroups}
            favorites={pipelineFavorites}
            onFavorites={setPipelineFavorites}
            currentId={view === 'deals' && dealMode !== 'all' ? pipeline : null}
            canEditPipelines={can(auth, 'settings.pipelines')}
            api={api}
            inboxCount={inbox.total}
            onSelect={selectPipeline}
            onInbox={can(auth, 'section.inbox') ? () => go('inbox') : null}
            onAll={openAllDeals}
            onChanged={() => refresh(pipeline, true)}
            onError={message}
            onNewDeal={newDeal}
            onCopy={
              mayCopyPipeline(auth)
                ? p => {
                    setDealMenu(false);
                    setCopyingPipeline(p);
                  }
                : undefined
            }
          />
        </div>
      )}
      <main className="main">
        {notice && (
          <aside className="service-notice" role="status">
            <Bell size="md" />
            <div>
              <strong>{notice.title}</strong> {notice.message}
            </div>
          </aside>
        )}
        {import.meta.env.VITE_PUBLIC_DEMO === '1' && <DemoNotice />}
        <React.Suspense fallback={<ScreenLoading />}>
          {view === 'deal' && deal ? (
            <DealPage
              phone={phone}
              api={api}
              canEditFields={can(auth, 'settings.pipelines')}
              canEditReasons={can(auth, 'settings.pipelines')}
              contactFields={customFields.filter(field => field.entity_type === 'contact')}
              fieldOrder={dealFieldOrder}
              fieldsShown={dealFieldsShown}
              onSaveFieldsShown={async keys => {
                const prev = dealFieldsShown;
                setDealFieldsShown(keys);
                try {
                  setDealFieldsShown(await api('/deal-fields-shown', { method: 'PUT', body: { keys } }));
                } catch (error) {
                  setDealFieldsShown(prev);
                  message(error);
                }
              }}
              onSaveFieldOrder={async keys => {
                const prev = dealFieldOrder;
                setDealFieldOrder(keys);
                try {
                  setDealFieldOrder(await api('/deal-field-order', { method: 'PUT', body: { keys } }));
                  return true;
                } catch (error) {
                  setDealFieldOrder(prev);
                  message(error);
                  return false;
                }
              }}
              onAddDealField={async (name, field_type, extra = {}) => {
                try {
                  await api('/custom-fields', {
                    method: 'POST',
                    body: { entity_type: 'deal', name, field_type, ...extra },
                  });
                  setCustomFields(await api('/custom-fields'));
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              deal={deal}
              stages={detailStages}
              pipelines={pipelines}
              pipelineGroups={pipelineGroups}
              pipelineFavorites={pipelineFavorites}
              users={ownerPool(auth, users)}
              note={note}
              setNote={setNote}
              onBack={returnFromDeal}
              onUpdate={updateDeal}
              onMovePipeline={moveDealToPipeline}
              onSaveField={(field, value) => saveCustomField(field, 'deal', deal.id, value)}
              onUploaded={async () => await reloadDeal(deal.id)}
              onAddNote={async (files = []) => {
                if (!note.trim() && !files.length) return; // примечание из одних файлов — можно
                const attachment_ids = await uploadDealFiles(deal.id, files);
                await api('/deals/' + deal.id + '/notes', { method: 'POST', body: { body: note, attachment_ids } });
                setNote('');
                await reloadDeal(deal.id);
              }}
              onPinNote={async (id, pinned) => {
                try {
                  await api('/deals/' + deal.id + '/notes/' + id, { method: 'PATCH', body: { pinned } });
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onAddCommunication={async (entry, files = []) => {
                const attachment_ids = await uploadDealFiles(deal.id, files);
                await api('/deals/' + deal.id + '/communications', {
                  method: 'POST',
                  body: { ...entry, attachment_ids },
                });
                await reloadDeal(deal.id);
              }}
              // итог звонка, «Повторить», привязка переписки к контакту (src/CommsCall.jsx, src/CommsThread.jsx)
              onCommsChanged={async () => await reloadDeal(deal.id)}
              onCommunicationImportant={async (item, important) => {
                try {
                  await api('/deals/' + deal.id + '/communications/' + item.id, {
                    method: 'PATCH',
                    body: { important },
                  });
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onTask={() => {
                setEditing({ deal_id: deal.id, deal_name: deal.name, owner_id: deal.owner_id });
                setModal('task');
              }}
              onSaveContact={async (id, patch) => {
                try {
                  const saved = await sendChecked(
                    extra => api('/contacts/' + id, { method: 'PATCH', body: { ...patch, ...extra } }),
                    { mode: 'edit' },
                  );
                  if (!saved) return false;
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onSaveContactField={async (field, id, fieldValue) => {
                try {
                  await api(`/custom-fields/${field.id}/values/${id}`, { method: 'PUT', body: { value: fieldValue } });
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onAddContactField={async (name, field_type, extra = {}) => {
                try {
                  await api('/custom-fields', {
                    method: 'POST',
                    body: { entity_type: 'contact', name, field_type, ...extra },
                  });
                  // новое поле сразу и в форме нового контакта (список полей контакта — из customFields)
                  setCustomFields(await api('/custom-fields'));
                  await reloadDeal(deal.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              canAddContactField={can(auth, 'settings.pipelines')}
              onCreateTask={async (data, files) => {
                const attachment_ids = await uploadDealFiles(deal.id, files);
                await api('/tasks', { method: 'POST', body: { ...data, deal_id: deal.id, attachment_ids } });
                const [freshDeal, freshTasks] = await Promise.all([fetchDeal(deal.id), loadMyTasks(auth.id)]);
                if (freshDeal) setDeal(freshDeal);
                setTasks(freshTasks);
                setTaskRevision(value => value + 1);
              }}
              onTaskEdit={task => {
                setEditing(task);
                setModal('task');
              }}
              onTaskComplete={async (task, result) =>
                !!(await save('/tasks/' + task.id, { completed: true, result }, 'PATCH'))
              }
              onTaskReopen={async task => !!(await save('/tasks/' + task.id, { completed: false }, 'PATCH'))}
              onTaskImportant={async (task, important) => !!(await save('/tasks/' + task.id, { important }, 'PATCH'))}
              onTaskChanged={() => refresh()}
              currentUser={auth}
              onTaskDelete={async task => {
                try {
                  await api('/tasks/' + task.id, { method: 'DELETE' });
                  await refresh();
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              canDeleteTask={can(auth, 'tasks.delete')}
              onOpenContact={id => openEntity('contact', id, deal.id)}
              onOpenCompany={id => openEntity('company', id, deal.id)}
              onOpenDeal={openDeal}
              onAddContact={async contactId => {
                try {
                  await api('/deals/' + deal.id + '/contacts', { method: 'POST', body: { contact_id: contactId } });
                  await reloadDeal(deal.id);
                  await refresh(pipeline, true);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onCreateContact={async data => {
                try {
                  const added = await sendChecked(
                    extra =>
                      api('/deals/' + deal.id + '/contacts/new', { method: 'POST', body: { ...data, ...extra } }),
                    { mode: 'link', draft: data },
                  );
                  if (!added) return false;
                  await reloadDeal(deal.id);
                  await refresh(pipeline, true);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onRemoveContact={async contactId => {
                try {
                  await api('/deals/' + deal.id + '/contacts/' + contactId, { method: 'DELETE' });
                  await reloadDeal(deal.id);
                  await refresh(pipeline, true);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              onDuplicate={async () => {
                try {
                  const created = await api('/deals/' + deal.id + '/duplicate', { method: 'POST' });
                  await refresh(pipeline, true);
                  await openDeal(created.id);
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              canDuplicate={can(auth, 'deals.create')}
              onDelete={async reason => {
                try {
                  await api('/deals/' + deal.id, { method: 'DELETE', body: { reason } });
                  await returnFromDeal();
                  await refresh(pipeline, true);
                } catch (err) {
                  message(err);
                }
              }}
              onError={message}
            />
          ) : view === 'deal' && dealSkeleton ? (
            <DealSkeleton
              hint={dealSkeleton}
              stages={dealSkeleton.pipeline_id === pipeline ? stages : []}
              phone={phone}
              onBack={returnFromDeal}
            />
          ) : view === 'entity' && entity ? (
            <EntityPage
              phone={phone}
              entity={entity}
              kind={entityKind}
              users={users}
              onUpdate={updateEntity}
              onBack={() =>
                returnDealId
                  ? (setReturnDealId(null), openDeal(returnDealId))
                  : go(entityKind === 'contact' ? 'contacts' : 'companies')
              }
              onEdit={() => {
                setEditing(entity);
                setModal(entityKind);
              }}
              onDelete={async () => {
                await api(`/${entityKind === 'contact' ? 'contacts' : 'companies'}/${entityId}`, { method: 'DELETE' });
                const back = returnDealId;
                go(back ? 'deals' : entityKind === 'contact' ? 'contacts' : 'companies');
                await refresh(pipeline, true);
                if (back) await openDeal(back);
              }}
              onDeal={openDeal}
              onRelated={openEntity}
              onSaveField={(field, value) => saveCustomField(field, entityKind, entityId, value)}
              onUploaded={async () =>
                setEntity(await api(`/${entityKind === 'contact' ? 'contacts' : 'companies'}/${entityId}`))
              }
              onError={message}
              onTask={() => {
                setEditing({ [entityKind + '_id']: entityId, [entityKind + '_name']: entity.name, owner_id: auth.id });
                setModal('task');
              }}
              onTaskEdit={task => {
                setEditing(task);
                setModal('task');
              }}
              onTaskComplete={async (task, result) =>
                !!(await save('/tasks/' + task.id, { completed: true, result }, 'PATCH'))
              }
              onTaskImportant={async (task, important) => !!(await save('/tasks/' + task.id, { important }, 'PATCH'))}
              onTaskDelete={async task => {
                try {
                  await api('/tasks/' + task.id, { method: 'DELETE' });
                  await refresh();
                  return true;
                } catch (error) {
                  message(error);
                  return false;
                }
              }}
              canDeleteTask={can(auth, 'tasks.delete')}
              onTaskChanged={() => refresh()}
              currentUser={auth}
              onAddNote={async body => {
                try {
                  await api(`/entity-notes/${entityKind}/${entityId}`, { method: 'POST', body: { body } });
                  setEntity(await api(`/${entityKind === 'contact' ? 'contacts' : 'companies'}/${entityId}`));
                  return true;
                } catch (e) {
                  message(e);
                  return false;
                }
              }}
            />
          ) : phone && view === 'tasks' ? (
            <MobileTasks
              api={api}
              auth={auth}
              revision={taskRevision}
              onMenu={() => setMobileMenu(!mobileMenu)}
              onSearch={() => go('search')}
              onNewTask={() => createFromMenu('task')}
              onOpenDeal={id => openDeal(id)}
              onOpenEntity={(kind, id) => openEntity(kind, id)}
              onChanged={quickChanged}
              onEdit={task => {
                setEditing(task);
                setModal('task');
              }}
              canDelete={can(auth, 'tasks.delete')}
            />
          ) : phone && view === 'today' ? (
            <MobileDay
              api={api}
              auth={auth}
              users={users}
              pipelineIds={pipelines.filter(p => !p.archived_at).map(p => String(p.id))}
              revision={taskRevision + dealRevision}
              onMenu={() => setMobileMenu(!mobileMenu)}
              onSearch={() => go('search')}
              onNewTask={can(auth, 'tasks.create') ? () => createFromMenu('task') : undefined}
              onOpenDeal={id => openDeal(id)}
              onOpenEntity={(kind, id) => openEntity(kind, id)}
              onOpenInbox={async (pipelineId, leadId) => {
                if (pipelineId && String(pipelineId) !== String(pipeline)) await selectPipeline(pipelineId);
                setInboxId(leadId);
                go('inbox');
              }}
              onError={message}
            />
          ) : phone && view === 'search' ? (
            <MobileSearch
              api={api}
              auth={auth}
              onBack={() => (window.history.length > 1 ? window.history.back() : go('tasks'))}
              onOpenDeal={id => openDeal(id)}
              onOpenEntity={(kind, id) => openEntity(kind, id)}
            />
          ) : phone && ['contacts', 'companies', 'all'].includes(view) ? (
            <MobileEntities
              view={view}
              revision={entityRevision}
              onMenu={() => setMobileMenu(!mobileMenu)}
              onSearch={() => go('search')}
              onView={next => go(next)}
              onNew={kind => createFromMenu(kind)}
              onOpenEntity={(kind, id) => openEntity(kind, id)}
            />
          ) : phone && view === 'deals' ? (
            <MobileDeals
              pipelines={pipelines.filter(p => !p.archived_at || p.id === pipeline)}
              pipelineGroups={pipelineGroups}
              pipelineFavorites={pipelineFavorites}
              pipeline={pipeline}
              allMode={dealMode === 'all'}
              stages={stages}
              filter={dealFilter}
              onFilter={next => {
                setDealFilter(next);
                setActiveSavedDealFilterId(null);
              }}
              filterCount={activeFilterCount}
              filterPanel={dealFilterPanel}
              onOpenFilter={() => setFilterOpen(true)}
              count={board.count}
              amount={board.amount}
              revision={dealRevision}
              onMenu={() => setMobileMenu(!mobileMenu)}
              onSearch={guest ? null : () => go('search')}
              onPipeline={id => selectPipeline(id)}
              onAll={() => openAllDeals()}
              onNewDeal={newDeal}
              onOpenDeal={id => openDeal(id)}
            />
          ) : (
            <>
              {!['reports', 'settings', 'pipeline-settings', 'inbox', 'search'].includes(view) && (
                <header className="topbar">
                  <button
                    className="hamburger"
                    aria-label={tr('Открыть меню')}
                    aria-expanded={mobileMenu}
                    onClick={() => setMobileMenu(!mobileMenu)}
                  >
                    <Menu size="lg" />
                  </button>
                  <div className={'top-title ' + (view === 'tasks' ? 'tasks-title' : '')}>
                    {view === 'deals' ? (
                      <>
                        <PipelinePicker
                          pipelines={pipelines.filter(p => !p.archived_at || p.id === pipeline)}
                          pipelineGroups={pipelineGroups}
                          favorites={pipelineFavorites}
                          pipeline={pipeline}
                          allMode={dealMode === 'all'}
                          onSelect={id => selectPipeline(id)}
                          onAll={() => openAllDeals()}
                        />
                        {/* сегменты в общей рамке, выбранный — акцентом */}
                        <div className="view-switch btn-group" role="group" aria-label={tr('Вид сделок')}>
                          <button
                            className={'btn btn-icon' + (dealMode === 'board' ? ' active' : '')}
                            aria-pressed={dealMode === 'board'}
                            title={tr('Воронка сделок')}
                            onClick={() => {
                              setDealMode('board');
                              setColumnsOpen(false);
                              navigate(pipeline ? `/deals?pipeline=${pipeline}` : '/deals');
                            }}
                          >
                            <Columns size="md" />
                          </button>
                          <button
                            className={'btn btn-icon' + (dealMode !== 'board' ? ' active' : '')}
                            aria-pressed={dealMode !== 'board'}
                            title={tr('Список сделок')}
                            onClick={() => {
                              if (dealMode === 'all') return;
                              setDealMode('list');
                              navigate(pipeline ? `/deals?pipeline=${pipeline}` : '/deals');
                            }}
                          >
                            <List size="md" />
                          </button>
                        </div>
                      </>
                    ) : view === 'tasks' ? (
                      <>
                        {/* линия, список, календарь — один переключатель;
                          «День / Неделя / Месяц» — только в календаре */}
                        <div className="view-switch btn-group" role="group" aria-label={tr('Вид задач')}>
                          {[
                            ['line', Columns, tr('Линия задач')],
                            ['list', List, tr('Список задач')],
                            ['calendar', Calendar, tr('Календарь задач')],
                          ].map(([key, Icon, title]) => {
                            const on =
                              key === 'calendar' ? ['day', 'week', 'month'].includes(taskMode) : taskMode === key;
                            return (
                              <button
                                key={key}
                                className={'btn btn-icon' + (on ? ' active' : '')}
                                aria-pressed={on}
                                title={title}
                                onClick={() => setTaskMode(key === 'calendar' ? taskPeriod : key)}
                              >
                                <Icon size="md" />
                              </button>
                            );
                          })}
                        </div>
                        {['day', 'week', 'month'].includes(taskMode) && (
                          <div className="task-periods btn-group" role="group" aria-label={tr('Период календаря')}>
                            {[
                              ['day', tr('День')],
                              ['week', tr('Неделя')],
                              ['month', tr('Месяц')],
                            ].map(([key, label]) => (
                              <button
                                key={key}
                                className={'btn' + (taskMode === key ? ' active' : '')}
                                aria-pressed={taskMode === key}
                                onClick={() => {
                                  setTaskPeriod(key);
                                  setTaskMode(key);
                                }}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    ) : view === 'all' ? (
                      <>
                        <span className="desktop-list-title">{tr('Все контакты и компании')}</span>
                        <span className="mobile-list-title">{tr('Все записи')}</span>
                      </>
                    ) : view === 'contacts' ? (
                      tr('Контакты')
                    ) : view === 'companies' ? (
                      tr('Компании')
                    ) : view === 'files' ? (
                      tr('ФАЙЛЫ')
                    ) : (
                      nav.find(n => n[0] === view)?.[2]
                    )}
                  </div>
                  {['deals', 'contacts', 'companies', 'all', 'tasks', 'files'].includes(view) && (
                    <div
                      className={'top-search ' + (filterOpen ? 'filter-active' : '')}
                      ref={topSearchRef}
                      // щелчок в любом месте строки (не только в поле ввода) открывает фильтр;
                      // в поле уже есть текст — показываем подсказки по нему, фильтр уходит (иначе оба окна
                      // открываются друг поверх друга); фильтр — значком и плашками условий
                      onMouseDown={event => {
                        if (event.target.closest('button, .search-suggest')) return;
                        const hasText = !!search.trim();
                        if (hasText) setFilterOpen(false);
                        else if (view !== 'files') setFilterOpen(true);
                        setSuggestOpen(true);
                        if (event.target !== searchInputRef.current) {
                          event.preventDefault();
                          searchInputRef.current?.focus();
                        }
                      }}
                    >
                      <button
                        type="button"
                        className="top-search-filter"
                        title={tr('Открыть фильтр')}
                        aria-label={
                          shownFilterCount
                            ? tr('Открыть фильтр, условий: {0}', { 0: shownFilterCount })
                            : tr('Открыть фильтр')
                        }
                        onClick={() => {
                          if (view !== 'files') setFilterOpen(true);
                          searchInputRef.current?.focus();
                        }}
                      >
                        {/* лупа и ползунки фильтра; подсказки «Поиск и фильтр» в строке нет */}
                        <Search size="md" />
                        <Sliders size="md" />
                        {shownFilterCount > 0 && (
                          <b className="filter-count" aria-hidden="true">
                            {shownFilterCount}
                          </b>
                        )}
                      </button>
                      {searchChips.length > 0 && (
                        <div className="search-chips">
                          {searchChips.map(c => (
                            <span className="search-chip" key={c.key}>
                              <button
                                type="button"
                                className="search-chip-label"
                                title={tr('Открыть фильтр')}
                                onClick={() => setFilterOpen(true)}
                              >
                                {c.label}
                              </button>
                              <button
                                type="button"
                                className="search-chip-x"
                                aria-label={tr('Убрать: ') + c.label}
                                title={tr('Убрать условие')}
                                onClick={() => removeChip(c)}
                              >
                                <Close size="xs" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <input
                        ref={searchInputRef}
                        aria-label={tr('Поиск и фильтр')}
                        value={search}
                        onFocus={() => setSuggestOpen(true)}
                        onKeyDown={event => {
                          if (event.key === 'Escape') {
                            setSuggestOpen(false);
                            setFilterOpen(false);
                            event.currentTarget.blur();
                          } else if (event.key === 'Enter') {
                            setSuggestOpen(false);
                          }
                        }}
                        onChange={event => {
                          setSearch(event.target.value);
                          setSuggestOpen(true);
                          // начали набирать — окно фильтра уходит, видны подсказки поиска;
                          // выбранные в окне условия при этом применяются, как при обычном закрытии
                          if (filterOpen) setFilterOpen(false);
                        }}
                      />
                      {/* при открытом окне фильтра подсказки не показываем: два окна друг поверх друга */}
                      {suggestOpen && !filterOpen && (
                        <SearchSuggest
                          query={search}
                          api={api}
                          onOpenDeal={id => {
                            setFilterOpen(false);
                            openDeal(id);
                          }}
                          onOpenEntity={(kind, id) => {
                            setFilterOpen(false);
                            openEntity(kind, id);
                          }}
                          onOpenSearch={query => {
                            setFilterOpen(false);
                            openSearchPage(query);
                          }}
                          onClose={() => setSuggestOpen(false)}
                        />
                      )}
                      {(search || searchChips.length > 0) && (
                        <button
                          type="button"
                          className="top-search-clear"
                          aria-label={searchChips.length ? tr('Сбросить поиск и все фильтры') : tr('Очистить поиск')}
                          title={searchChips.length ? tr('Сбросить поиск и все фильтры') : tr('Очистить поиск')}
                          onClick={clearSearchAndFilter}
                        >
                          <Close size="sm" />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="top-actions">
                    {view === 'deals' && (
                      <>
                        <span className="total-label">
                          {fmtCount(board.count)} {dealNoun(board.count)}: <strong>{money(board.amount)}</strong>
                        </span>
                        <input
                          ref={importRef}
                          type="file"
                          accept=".csv,text/csv"
                          hidden
                          onChange={async e => {
                            const file = e.target.files?.[0];
                            if (!file) return;
                            try {
                              const result = await api('/import/deals.csv', {
                                method: 'POST',
                                body: { pipeline_id: pipeline, csv: await file.text() },
                              });
                              await refresh();
                              message(
                                tr('Импортировано: {0}, пропущено: {1}', { 0: result.imported, 1: result.skipped }),
                              );
                            } catch (err) {
                              message(err);
                            } finally {
                              e.target.value = '';
                            }
                          }}
                        />
                      </>
                    )}
                    {view === 'tasks' && <span className="total-label">{(n => `${n} ${taskNoun(n)}`)(taskTotal)}</span>}
                    {['contacts', 'companies', 'all'].includes(view) && (
                      <span className="total-label">
                        {entityTotal}{' '}
                        {entityNoun(
                          view === 'contacts' ? 'contact' : view === 'companies' ? 'company' : 'all',
                          entityTotal,
                        )}
                      </span>
                    )}
                    {view === 'files' && (
                      <>
                        <span className="total-label">
                          {fileTotal} {fileNoun(fileTotal)}
                        </span>
                        <button className="btn btn-primary" onClick={() => setFileUploadOpen(true)}>
                          <Add size="sm" /> {tr('ДОБАВИТЬ ФАЙЛ')}
                        </button>
                      </>
                    )}
                    {['contacts', 'companies'].includes(view) && (
                      <div className="entity-actions" ref={entityActionsRef}>
                        <input
                          ref={entityImportRef}
                          type="file"
                          accept=".csv,text/csv"
                          hidden
                          onChange={async event => {
                            const file = event.target.files?.[0];
                            if (!file) return;
                            try {
                              const kind = view;
                              const result = await api(`/import/${kind}.csv`, {
                                method: 'POST',
                                body: { csv: await file.text() },
                              });
                              await refresh(pipeline, true);
                              message(
                                tr('Импортировано: {0}, пропущено: {1}', { 0: result.imported, 1: result.skipped }),
                              );
                            } catch (error) {
                              message(error);
                            } finally {
                              event.target.value = '';
                            }
                          }}
                        />
                        <button
                          className="entity-more"
                          aria-label={tr('Ещё')}
                          aria-expanded={entityMenuOpen}
                          onClick={() => setEntityMenuOpen(open => !open)}
                        >
                          {tr('Ещё ···')}
                        </button>
                        {entityMenuOpen && (
                          <div className="entity-actions-menu">
                            <button
                              onClick={() => {
                                setEntityMenuOpen(false);
                                entityImportRef.current?.click();
                              }}
                            >
                              <Upload size="sm" /> {tr('Импорт CSV')}
                            </button>
                            <button
                              onClick={() => {
                                setEntityMenuOpen(false);
                                window.location.assign(appPath(`/api/export/${view}.csv`));
                              }}
                            >
                              <Download size="sm" /> {tr('Экспорт CSV')}
                            </button>
                            {['contacts', 'companies'].includes(view) && (
                              <button
                                onClick={() => {
                                  setEntityMenuOpen(false);
                                  setDuplicatesKind(view === 'contacts' ? 'contact' : 'company');
                                }}
                              >
                                <Copy size="sm" /> {tr('Найти дубли')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                    {view === 'deals' && boardMore && (
                      <div className="board-more">
                        <button
                          className="icon-btn btn btn-icon"
                          title={tr('Ещё')}
                          aria-label={tr('Ещё')}
                          aria-expanded={moreOpen}
                          onClick={() => setMoreOpen(v => !v)}
                        >
                          <More size="md" />
                        </button>
                        {moreOpen && (
                          <>
                            <button
                              className="board-more-scrim"
                              aria-label={tr('Закрыть меню')}
                              onClick={() => setMoreOpen(false)}
                            />
                            <div className="board-more-menu" role="menu">
                              {dealMode === 'board' && canBulk && (
                                <button
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreOpen(false);
                                    setBulkMode(true);
                                  }}
                                >
                                  <SelectMode size="md" />
                                  {tr('Массовые действия')}
                                </button>
                              )}
                              {can(auth, 'deals.import') && (
                                <button
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreOpen(false);
                                    importRef.current?.click();
                                  }}
                                >
                                  <Upload size="md" />
                                  {tr('Импорт CSV')}
                                </button>
                              )}
                              {can(auth, 'deals.export') && (
                                <button
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreOpen(false);
                                    window.location.assign(appPath('/api/export/deals.csv'));
                                  }}
                                >
                                  <Download size="md" />
                                  {tr('Экспорт CSV')}
                                </button>
                              )}
                              {dealMode === 'board' && can(auth, 'settings.pipelines') && (
                                <button
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreOpen(false);
                                    setCardLayoutOpen(true);
                                  }}
                                >
                                  <Layout size="md" />
                                  {tr('Внешний вид карточки')}
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    {view === 'deals' && (dealMode === 'board' ? can(auth, 'settings.pipelines') : true) && (
                      <button
                        className="outline-btn btn"
                        data-columns-toggle
                        onClick={() =>
                          dealMode === 'board' ? go('pipeline-settings') : setColumnsOpen(value => !value)
                        }
                      >
                        {tr('НАСТРОИТЬ')}
                      </button>
                    )}
                    {['contacts', 'companies', 'all'].includes(view) && (
                      <button
                        className="outline-btn btn entity-configure"
                        data-columns-toggle
                        onClick={() => setColumnsOpen(value => !value)}
                      >
                        {tr('НАСТРОИТЬ')}
                      </button>
                    )}
                    {['deals', 'tasks', 'contacts', 'companies', 'all'].includes(view) &&
                      (view !== 'deals' || newDeal) && (
                        <button
                          className="btn btn-primary"
                          onClick={() => {
                            setEditing(null);
                            setModal(
                              view === 'deals'
                                ? 'deal'
                                : view === 'tasks'
                                  ? 'task'
                                  : view === 'companies'
                                    ? 'company'
                                    : 'contact',
                            );
                          }}
                        >
                          <Add size="sm" />{' '}
                          {view === 'deals'
                            ? tr('НОВАЯ СДЕЛКА')
                            : view === 'tasks'
                              ? tr('НОВАЯ ЗАДАЧА')
                              : view === 'companies'
                                ? tr('НОВАЯ КОМПАНИЯ')
                                : tr('НОВЫЙ КОНТАКТ')}
                        </button>
                      )}
                  </div>
                </header>
              )}
              {dealFilterPanel}
              {view === 'tasks' && filterOpen && (
                <TaskFilter
                  userId={auth.id}
                  filter={taskFilter}
                  state={taskState}
                  users={users}
                  onApply={(next, nextState) => {
                    setTaskFilter(next);
                    setTaskState(nextState);
                    setFilterOpen(false);
                  }}
                  onReset={() => {
                    setTaskFilter(myTaskFilter(auth.id));
                    setTaskState('open');
                    setSearch('');
                    setFilterOpen(false);
                  }}
                  onClose={() => setFilterOpen(false)}
                />
              )}
              {['contacts', 'companies', 'all'].includes(view) && filterOpen && (
                <EntityFilter
                  kind={view === 'contacts' ? 'contact' : view === 'companies' ? 'company' : 'all'}
                  filter={entityFilter}
                  users={users}
                  onApply={next => {
                    setEntityFilter(next);
                    setFilterOpen(false);
                  }}
                  onReset={() => {
                    setEntityFilter(emptyEntityFilter);
                    setSearch('');
                    setFilterOpen(false);
                  }}
                  onClose={() => setFilterOpen(false)}
                />
              )}
              {view === 'deals' && dealMode === 'board' && bulkMode && (
                <DealBulkActions
                  active
                  selected={boardCards.filter(d => boardSel.includes(d.id))}
                  all={boardAll}
                  totalCount={board.count}
                  onSelectAll={() => {
                    setBoardSelIds([]);
                    setBoardAll({
                      query: dealQueryString,
                      stage: null,
                      count: board.count,
                      amount: board.amount,
                      pipelines: board.pipelines,
                    });
                  }}
                  onClear={() => setBoardSel([])}
                  onClose={() => {
                    setBulkMode(false);
                    setBoardSel([]);
                  }}
                  api={api}
                  users={users}
                  auth={auth}
                  onError={message}
                  onBulk={(action, ids, payload) => bulkDeals(action, ids, payload, boardAll)}
                />
              )}
              {view === 'deals' && dealMode === 'board' && (
                <div className="board">
                  {/* колонка «Входящие» — не у гостя: заявок он не видит и сделок не заводит */}
                  {!guest && (
                    <section className="column inbox-column">
                      <div className="column-head inbox-column-head">
                        <h3>{tr('ВХОДЯЩИЕ')}</h3>
                        <span>
                          {tr('Заявок:')} {fmtCount(inbox.total)}
                        </span>
                      </div>
                      <div className="column-body">
                        {firstActiveStage &&
                          can(auth, 'deals.create') &&
                          (quickAddStageId === firstActiveStage.id ? (
                            <QuickDealForm
                              stageId={firstActiveStage.id}
                              stages={stages.filter(s => s.kind === 'active')}
                              onCancel={() => setQuickAddStageId(null)}
                              onSubmit={quickAddDeal}
                            />
                          ) : (
                            <button className="quick-add" onClick={() => setQuickAddStageId(firstActiveStage.id)}>
                              {tr('Быстрое добавление')}
                            </button>
                          ))}
                        {inbox.items.map(item => (
                          <button
                            className="inbox-board-card"
                            key={item.id}
                            onClick={() => {
                              setInboxId(item.id);
                              go('inbox');
                            }}
                          >
                            <small>{day(item.created_at)}</small>
                            <b>{item.title}</b>
                            <span>{item.contact_name || item.company_name || item.email || item.phone}</span>
                            <em>{item.source || tr('Без источника')}</em>
                          </button>
                        ))}
                        {inbox.next != null && (
                          <button className="column-more" onClick={() => go('inbox')}>
                            {tr('Показаны')} {fmtCount(inbox.items.length)} {tr('из')} {fmtCount(inbox.total)}
                            {tr(', остальные — в «Входящих»')}
                          </button>
                        )}
                        {inbox.ready && inbox.total === 0 && (
                          <button className="inbox-board-empty" onClick={() => go('inbox')}>
                            {tr('Новых заявок нет')}
                          </button>
                        )}
                      </div>
                    </section>
                  )}
                  {boardNewTabMenu}
                  {stages.map(stage => {
                    const col = board.stages[stage.id] || { count: 0, amount: 0, items: [] };
                    const cards = col.items,
                      stageFull = cards.length >= col.count;
                    const shown = boardDrag.drag ? cards.filter(d => d.id !== boardDrag.drag.id) : cards;
                    const items = shown.map((d, i) => (
                      <DealCard
                        key={d.id}
                        deal={d}
                        index={i}
                        fields={dealCardFields}
                        showAvatar={dealCardShowAvatar}
                        customFields={customFields}
                        onOpen={cardOpen}
                        onNewTab={phone ? undefined : onCardNewTab}
                        onTasks={phone || !canQuickPanel(auth) ? undefined : openQuickDeal}
                        onChat={phone || !canOpenChat(auth) ? undefined : openChat}
                        onPointerDown={canDragDeal(auth) ? boardDrag.onPointerDown : undefined}
                        wasDragged={boardDrag.wasDragged}
                        selected={
                          boardAll ? boardAll.stage == null || boardAll.stage === d.stage_id : boardSel.includes(d.id)
                        }
                        onSelect={bulkMode ? cardSelect : undefined}
                      />
                    ));
                    const stageIds = cards.map(d => d.id),
                      stageAll = boardAll
                        ? boardAll.stage == null || boardAll.stage === stage.id
                        : stageIds.length > 0 && stageFull && stageIds.every(id => boardSel.includes(id));
                    if (boardDrag.drag && boardDrag.drag.overStage === stage.id)
                      items.splice(
                        Math.min(boardDrag.drag.overIndex, items.length),
                        0,
                        <div
                          key="ph"
                          data-board-item="ph"
                          className="deal-card-placeholder"
                          style={{ height: boardDrag.drag.height }}
                        />,
                      );
                    const target =
                      boardDrag.drag && boardDrag.drag.overStage === stage.id && boardDrag.drag.fromStage !== stage.id;
                    return (
                      <section
                        key={stage.id}
                        data-stage-id={stage.id}
                        className={'column' + (target ? ' is-drop-target' : '')}
                      >
                        <div className="column-head" style={{ borderBottomColor: stage.color }}>
                          {bulkMode && col.count > 0 && (
                            <label className="column-check">
                              <input
                                type="checkbox"
                                className="check"
                                checked={stageAll}
                                onChange={() => {
                                  if (boardAll) setBoardSel([]);
                                  else if (stageAll) setBoardSel(boardSel.filter(id => !stageIds.includes(id)));
                                  else if (stageFull) setBoardSel([...new Set([...boardSel, ...stageIds])]);
                                  // в колонке загружены не все карточки — выбираем все по запросу колонки
                                  else {
                                    setBoardSelIds([]);
                                    setBoardAll({
                                      query: `${dealQueryString}&stage_id=${stage.id}`,
                                      stage: stage.id,
                                      count: col.count,
                                      amount: col.amount,
                                      pipelines: [pipeline],
                                    });
                                  }
                                }}
                                aria-label={tr('Выбрать все сделки этапа {0}', { 0: stage.name })}
                              />
                            </label>
                          )}
                          <h3>{stage.name.toUpperCase()}</h3>
                          <span>
                            {fmtCount(col.count)} {dealNoun(col.count)}: {money(col.amount)}
                          </span>
                        </div>
                        <div className="column-body">
                          {items}
                          {!stageFull && (
                            <ColumnMore shown={cards.length} total={col.count} onMore={() => board.more(stage.id)} />
                          )}
                          {col.count === 0 && !target && (
                            <div className="column-empty">
                              {activeFilterCount || search
                                ? tr('Нет сделок по фильтру')
                                : canDragDeal(auth)
                                  ? tr('Перетащите сделку сюда')
                                  : tr('Сделок пока нет')}
                            </div>
                          )}
                        </div>
                      </section>
                    );
                  })}
                </div>
              )}
              {view === 'deals' && dealMode !== 'board' && (
                <DealTable
                  query={dealQueryString}
                  revision={dealRevision}
                  summary={board}
                  showPipeline={dealMode === 'all'}
                  onOpen={openDeal}
                  onTasks={canQuickPanel(auth) ? openQuickDeal : undefined}
                  api={api}
                  users={users}
                  auth={auth}
                  customFields={customFields}
                  columnsOpen={columnsOpen}
                  onCloseColumns={() => setColumnsOpen(false)}
                  onError={message}
                  onBulk={bulkDeals}
                />
              )}
              {view === 'tasks' && <ReminderOffer userId={auth.id} />}
              {view === 'tasks' && (
                <TasksView
                  auth={auth}
                  revision={taskRevision}
                  onPatch={async (task, patch) => !!(await save('/tasks/' + task.id, patch, 'PATCH'))}
                  api={api}
                  onQuickChanged={quickChanged}
                  onQuickDeal={openQuickDeal}
                  onError={message}
                  onTotal={setTaskTotal}
                  onRestore={async task => {
                    try {
                      await api('/tasks/' + task.id + '/restore', { method: 'POST' });
                      setTasks(await loadMyTasks(auth.id));
                      setTaskRevision(value => value + 1);
                      return true;
                    } catch (error) {
                      message(error);
                      return false;
                    }
                  }}
                  search={search}
                  state={taskState}
                  setState={value => {
                    setTaskState(value);
                    setTaskFilter(current => ({ ...current, preset: '' }));
                  }}
                  filter={taskFilter}
                  currentUserId={auth.id}
                  mode={taskMode}
                  onModeChange={setTaskMode}
                  onDeal={openDeal}
                  onEntity={openEntity}
                  onEdit={t => {
                    setEditing(t);
                    setModal('task');
                  }}
                  onComplete={async (t, result) =>
                    !!(await save('/tasks/' + t.id, { completed: true, result }, 'PATCH'))
                  }
                  onReopen={async t => !!(await save('/tasks/' + t.id, { completed: false }, 'PATCH'))}
                  onImportant={async (t, important) => !!(await save('/tasks/' + t.id, { important }, 'PATCH'))}
                  onFilter={setTaskFilter}
                  pipelines={pipelines}
                  showOwnerFilter={seesTeam(auth)}
                  canPatchTask={task => can(auth, 'tasks.edit') && mayRescheduleTask(auth, task)}
                  onDelete={async t => {
                    try {
                      await api('/tasks/' + t.id, { method: 'DELETE' });
                      await refresh(pipeline, true);
                      return true;
                    } catch (error) {
                      message(error);
                      return false;
                    }
                  }}
                  onBulk={async body => {
                    try {
                      await api('/tasks/bulk', { method: 'POST', body });
                      await refresh(pipeline, true);
                      return true;
                    } catch (error) {
                      message(error);
                      return false;
                    }
                  }}
                  users={ownerPool(auth, users)}
                  canDelete={can(auth, 'tasks.delete')}
                  canEdit={can(auth, 'tasks.edit')}
                  canEditTasks={canEditChecklist(auth)}
                />
              )}
              {view === 'contacts' && (
                <EntityList
                  kind="contact"
                  filter={entityFilter}
                  columnsOpen={columnsOpen}
                  onCloseColumns={() => setColumnsOpen(false)}
                  customFields={customFields}
                  api={api}
                  users={users}
                  auth={auth}
                  onTasksCreated={() => refresh(pipeline, true)}
                  onError={message}
                  onCount={setEntityTotal}
                  reloadToken={entityRevision}
                  search={search}
                  onOpen={c => openEntity('contact', c.id)}
                  onEdit={c => {
                    setEditing(c);
                    setModal('contact');
                  }}
                />
              )}
              {view === 'companies' && (
                <EntityList
                  kind="company"
                  filter={entityFilter}
                  columnsOpen={columnsOpen}
                  onCloseColumns={() => setColumnsOpen(false)}
                  customFields={customFields}
                  api={api}
                  users={users}
                  auth={auth}
                  onTasksCreated={() => refresh(pipeline, true)}
                  onError={message}
                  onCount={setEntityTotal}
                  reloadToken={entityRevision}
                  search={search}
                  onOpen={c => openEntity('company', c.id)}
                  onEdit={c => {
                    setEditing(c);
                    setModal('company');
                  }}
                />
              )}
              {view === 'files' && (
                <FilesView
                  api={api}
                  search={search}
                  onError={message}
                  onCount={setFileTotal}
                  onOpen={(kind, id) => (kind === 'deal' ? openDeal(id) : openEntity(kind, id))}
                  uploadOpen={fileUploadOpen}
                  onCloseUpload={() => setFileUploadOpen(false)}
                />
              )}
              {view === 'all' && (
                <EntityList
                  kind="all"
                  filter={entityFilter}
                  columnsOpen={columnsOpen}
                  onCloseColumns={() => setColumnsOpen(false)}
                  customFields={customFields}
                  api={api}
                  users={users}
                  auth={auth}
                  onError={message}
                  onCount={setEntityTotal}
                  reloadToken={entityRevision}
                  search={search}
                  onOpen={c => openEntity(c._kind, c.id)}
                  onEdit={c => {
                    setEditing(c);
                    setModal(c._kind);
                  }}
                />
              )}
              {view === 'search' && (
                <SearchPage
                  key={searchPageKey}
                  api={api}
                  pipelines={pipelines}
                  users={users}
                  auth={auth}
                  onOpenDeal={openDeal}
                  onOpenEntity={(kind, id) => openEntity(kind, id)}
                  onError={message}
                  onMenu={() => setMobileMenu(!mobileMenu)}
                />
              )}
              {view === 'reports' && (
                <Reports
                  tabRequest={reportTabRequest}
                  api={api}
                  pipelines={pipelines}
                  pipelineGroups={pipelineGroups}
                  pipelineFavorites={pipelineFavorites}
                  pipeline={pipeline}
                  users={users}
                  auth={auth}
                  onDeal={openDeal}
                  onEntity={(kind, id) => openEntity(kind, id)}
                  // «Открыть списком» из панели сделок за цифрой: список всех воронок с отбором «Из отчёта»
                  onOpenDeals={async (ids, label) => {
                    await openAllDeals();
                    setDealFilter({ ...emptyDealFilter, ids: ids.map(String), idsLabel: label });
                    setActiveSavedDealFilterId(null);
                  }}
                  onError={message}
                  onMenu={() => setMobileMenu(!mobileMenu)}
                  onTab={setReportTabNow}
                  // «Выполнить» в «Моём дне» — то же быстрое окно сделки, что у счётчика задач на доске
                  onQuickDeal={phone || !canQuickPanel(auth) ? undefined : openQuickDeal}
                  quickDealId={quickDeal?.id ?? null}
                  revision={dealRevision}
                  // заявка из «Моего дня» открывается во «Входящих» своей воронки
                  onOpenInbox={async (pipelineId, leadId) => {
                    if (pipelineId && String(pipelineId) !== String(pipeline)) await selectPipeline(pipelineId);
                    setInboxId(leadId);
                    go('inbox');
                  }}
                />
              )}
              {view === 'chats' && (
                <DialogsPage
                  api={api}
                  auth={auth}
                  users={users}
                  onOpenDeal={openDeal}
                  onOpenLead={async (leadId, pipelineId) => {
                    if (pipelineId && String(pipelineId) !== String(pipeline)) await selectPipeline(pipelineId);
                    setInboxId(leadId);
                    go('inbox');
                  }}
                  onStage={quickStage}
                  onError={message}
                />
              )}
              {view === 'inbox' && (
                <InboxPage
                  revision={inboxTick}
                  pendingTotal={inbox.total}
                  selectedId={inboxId}
                  pipeline={pipeline}
                  stages={stages}
                  users={ownerPool(auth, users)}
                  auth={auth}
                  api={api}
                  onError={message}
                  onBack={() => go('deals')}
                  onCreated={() => refresh(pipeline)}
                  onChanged={() => refresh(pipeline)}
                  onAccepted={async id => {
                    await refresh(pipeline);
                    await openDeal(id);
                  }}
                  onOpenDeal={openDeal}
                />
              )}
              {view === 'pipeline-settings' && (
                <PipelineDesigner
                  auth={auth}
                  pipeline={pipeline}
                  pipelines={pipelines}
                  pipelineGroups={pipelineGroups}
                  pipelineFavorites={pipelineFavorites}
                  stages={stages}
                  revision={dealRevision}
                  api={api}
                  onError={message}
                  onBack={() => go('deals')}
                  onSelectPipeline={id => refresh(id)}
                  onEditPipeline={p => {
                    setEditing(p);
                    setModal('pipeline');
                  }}
                  onEditStage={stage => {
                    setEditing(stage);
                    setModal('stage');
                  }}
                  onAddStage={() => {
                    setEditing({ pipeline_id: pipeline });
                    setModal('stage');
                  }}
                  onRefresh={refresh}
                />
              )}
              {view === 'settings' && (
                <SettingsPage
                  sectionRequest={settingsRequest}
                  notificationCount={notifications.length}
                  donateDue={donateDue}
                  updateDue={updateDue}
                  onNotificationsChanged={loadNotifications}
                  auth={auth}
                  users={users}
                  groups={groups}
                  pipelines={pipelines}
                  pipeline={pipeline}
                  stages={stages}
                  customFields={customFields}
                  api={api}
                  onError={message}
                  onRefresh={refresh}
                  onMenu={() => setMobileMenu(!mobileMenu)}
                  onAddCustomField={() => {
                    setEditing(null);
                    setModal('customField');
                  }}
                  onEditCustomField={f => {
                    setEditing(f);
                    setModal('customField');
                  }}
                  onAddUser={() => {
                    setEditing(null);
                    setModal('user');
                  }}
                  onEditUser={u => {
                    setEditing(u);
                    setModal('user');
                  }}
                  onAddPipeline={() => {
                    setEditing(null);
                    setModal('pipeline');
                  }}
                  onEditPipeline={p => {
                    setEditing(p);
                    setModal('pipeline');
                  }}
                  onAddStage={id => {
                    setEditing({ pipeline_id: id || pipeline });
                    setModal('stage');
                  }}
                  onEditStage={s => {
                    setEditing(s);
                    setModal('stage');
                  }}
                  onLogout={async () => {
                    await api('/logout', { method: 'POST' });
                    forgetSkin();
                    setAuth(null);
                  }}
                />
              )}
            </>
          )}
        </React.Suspense>
      </main>
      <React.Suspense fallback={null}>
        {duplicatesKind && (
          <Duplicates
            kind={duplicatesKind}
            api={api}
            customFields={customFields}
            onClose={() => setDuplicatesKind(null)}
            onOpen={id => {
              const kind = duplicatesKind;
              setDuplicatesKind(null);
              openEntity(kind, id);
            }}
            onMerged={() => refresh()}
            onError={message}
          />
        )}
      </React.Suspense>
      <UndoToast api={api} onUndone={() => refresh()} onError={message} />
      {copyingPipeline && (
        <React.Suspense fallback={null}>
          <PipelineCopyDialog
            pipeline={copyingPipeline}
            api={api}
            auth={auth}
            users={users}
            onError={message}
            onClose={() => setCopyingPipeline(null)}
            onDone={async created => {
              setCopyingPipeline(null);
              await selectPipeline(created.id);
            }}
          />
        </React.Suspense>
      )}
      {duplicateAsk && (
        <React.Suspense fallback={null}>
          <DuplicateDialog
            ask={duplicateAsk}
            api={api}
            pipelines={pipelines}
            pipelineId={pipeline}
            canCreateDeal={can(auth, 'deals.create')}
            canEnrich={can(auth, 'contacts.edit') && can(auth, 'see.contact_details')}
            onAnswer={extra => {
              duplicateAsk.resolve(extra);
              setDuplicateAsk(null);
            }}
            onOpen={(kind, id) => {
              duplicateAsk.resolve(null);
              setDuplicateAsk(null);
              setModal(null);
              setEditing(null);
              openEntity(kind, id);
            }}
            onDeal={async id => {
              duplicateAsk.resolve(null);
              setDuplicateAsk(null);
              setModal(null);
              setEditing(null);
              await openDeal(id);
              refresh(pipeline, true);
            }}
          />
        </React.Suspense>
      )}
      {error && (
        <div className="toast" role="alert">
          {error}
          <button onClick={() => setError('')}>
            <Close size="sm" />
          </button>
        </div>
      )}
      {canOpenChat(auth) && (
        <ChatDock
          auth={auth}
          phone={phone}
          quickOpen={!!quickDeal && !phone}
          onOpenDeal={openDeal}
          onError={message}
          onOpenChange={setChatOpen}
        />
      )}
      {quickDeal && !phone && !(chatOpen && canOpenChat(auth)) && (
        <React.Suspense fallback={null}>
          <DealQuickPanel
            auth={auth}
            dealId={quickDeal.id}
            focus={quickDeal.kind}
            doneTaskId={quickDeal.done ? quickDeal.task : null}
            doneAt={quickDeal.at}
            spotTaskId={quickDeal.task}
            revision={dealRevision}
            api={api}
            onClose={closeQuickDeal}
            onOpenDeal={id => {
              setQuickDeal(null);
              openDeal(id);
            }}
            onOpenContact={id => {
              setQuickDeal(null);
              openEntity('contact', id);
            }}
            onSwitchDeal={id => openQuickDeal(id)}
            onStage={quickStage}
            onChanged={quickChanged}
            users={ownerPool(auth, users)}
            onError={message}
          />
        </React.Suspense>
      )}
      {lossDrop && (
        <LossReasonDialog
          api={api}
          canEditReasons={can(auth, 'settings.pipelines')}
          dealName={lossDrop.name}
          stageName={lossDrop.stageName}
          onError={message}
          onCancel={() => setLossDrop(null)}
          onConfirm={async reason => {
            const item = lossDrop;
            setLossDrop(null);
            if (item.move) await moveDeal(item.id, item.stageId, reason);
            else await dropDealAt(item.id, item.stageId, item.index, reason);
          }}
        />
      )}
      {globalSearch && (
        <GlobalSearch
          api={api}
          initialQuery={globalSearch.query}
          section={globalSearch.section}
          anchor={globalSearch.anchor}
          onSectionSearch={query => {
            setSearch(query);
            setGlobalSearch(null);
          }}
          onClose={() => setGlobalSearch(null)}
          onOpenDeal={openDeal}
          onOpenEntity={openEntity}
          onError={message}
        />
      )}
      {cardLayoutOpen && view === 'deals' && dealMode === 'board' && (
        <React.Suspense fallback={null}>
          <DealCardLayoutEditor
            pipelineName={pipelines.find(item => item.id === pipeline)?.name}
            fields={dealCardFields}
            showAvatar={dealCardShowAvatar}
            customFields={customFields}
            onClose={() => setCardLayoutOpen(false)}
            onSave={async ({ fields, showAvatar }) => {
              try {
                const saved = await api('/pipelines/' + pipeline + '/card-layout', {
                  method: 'PUT',
                  body: { fields, show_avatar: showAvatar },
                });
                setDealCardFields(saved.fields);
                setDealCardShowAvatar(saved.show_avatar);
                setCardLayoutOpen(false);
              } catch (error) {
                message(error);
              }
            }}
          />
        </React.Suspense>
      )}
      {donate?.due && !donateClosed && view !== 'settings' && !modal && (
        <DonateWelcome reminder={donate} onLater={donateLater} onClose={() => setDonateClosed(true)} />
      )}
      {modal && (
        <Modal
          key={modal + String(editing?.id || 'new')}
          type={modal}
          initial={editing}
          stages={stages}
          groups={groups}
          users={modal === 'deal' || modal === 'task' ? ownerChoices(auth, users, editing?.owner_id) : users}
          currentUser={auth}
          pipelines={pipelines}
          pipeline={pipeline}
          onClose={() => {
            setModal(null);
            setEditing(null);
          }}
          onOpenEntity={(kind, id) => {
            setModal(null);
            setEditing(null);
            openEntity(kind, id);
          }}
          onError={message}
          onChanged={async () => {
            setModal(null);
            setEditing(null);
            await refresh();
          }}
          onSave={async data => {
            const path =
              modal === 'deal'
                ? editing?.id
                  ? '/deals/' + editing.id
                  : '/deals/quick'
                : modal === 'task'
                  ? editing?.id
                    ? '/tasks/' + editing.id
                    : '/tasks'
                  : modal === 'contact'
                    ? editing?.id
                      ? '/contacts/' + editing.id
                      : '/contacts'
                    : modal === 'company'
                      ? editing?.id
                        ? '/companies/' + editing.id
                        : '/companies'
                      : modal === 'user'
                        ? editing?.id
                          ? '/users/' + editing.id
                          : '/users'
                        : modal === 'pipeline'
                          ? editing?.id
                            ? '/pipelines/' + editing.id
                            : '/pipelines'
                          : modal === 'customField'
                            ? editing?.id
                              ? '/custom-fields/' + editing.id
                              : '/custom-fields'
                            : editing?.id
                              ? '/stages/' + editing.id
                              : '/stages';
            // контакт и компания: найденный дубль — окно выбора; новая сделка с новым контактом — «Привязать к сделке»
            const ask =
              modal === 'contact' || modal === 'company'
                ? { mode: editing?.id ? 'edit' : 'new', draft: data }
                : modal === 'deal' && !editing?.id
                  ? { mode: 'link', draft: { phone: data.contact_phone, email: data.contact_email } }
                  : null;
            const result = await save(path, data, editing?.id ? 'PATCH' : 'POST', ask);
            if (result && modal === 'deal' && result.id) openDeal(result.id);
            if (result && modal === 'pipeline' && result.id) refresh(result.id);
          }}
        />
      )}
    </div>
  );
}

const rootNode = document.getElementById('root');
createRoot(rootNode).render(<App />);
