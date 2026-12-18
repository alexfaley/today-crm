// today CRM: свои пиктограммы. Сетка 24, линия 1,125 как у Phosphor light, прямые концы и углы; значки меню — в поле 4–20; знак today — квадратная
// точка внизу справа, как в «t.» логотипа (класс pd — её цвет можно задать отдельно).
// Как пользоваться: import { Task, Close } from './icons.jsx'; <Task size="sm" />. Имена — по смыслу, размер — только
// шкалой xs | sm | md | lg | xl (токены --icon-*). Каталог — /settings#icons (вне меню настроек). Новый значок — сюда одной строкой;
// сторож tests/icons.test.js.
import { t } from './i18n.js';
import './icons.css';

export const ICON_SIZES = ['xs', 'sm', 'md', 'lg', 'xl'];
// реестр для каталога значков (/settings#icons): ключ, подпись, компонент
export const ICONS = [];

const DOT = <rect className="pd" x="17.5" y="17.5" width="3" height="3" fill="currentColor" stroke="none" />;
// квадратная точка 2×2 под тонкую линию; x, y — угол прежней точки 2,5×2,5, центр остаётся на месте
const sq = (x, y, s = 2) => (
  <rect
    key={`${x}-${y}`}
    className="pf"
    x={x + (2.5 - s) / 2}
    y={y + (2.5 - s) / 2}
    width={s}
    height={s}
    fill="currentColor"
    stroke="none"
  />
);

// filled — заливной рисунок на сетке 256 (значки форматов файлов по Phosphor, MIT): без линии, цвет от текста
function icon(key, label, body, { filled = false } = {}) {
  const look = filled
    ? { viewBox: '0 0 256 256', fill: 'currentColor', stroke: 'none' }
    : {
        viewBox: '0 0 24 24',
        stroke: 'currentColor',
        strokeWidth: '1.125',
        strokeLinecap: 'square',
        strokeLinejoin: 'miter',
      };
  function Icon({ size = 'md', fill = 'none', className = '', ...rest }) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        fill={fill}
        {...look}
        className={`pg pg-${size} pg-${key}${className ? ' ' + className : ''}`}
        aria-hidden={rest['aria-label'] ? undefined : 'true'}
        {...rest}
      >
        {body}
      </svg>
    );
  }
  // имя для кода: 'file-upload' → FileUpload
  const name = key.replace(/(^|-)(\w)/g, (m, d, c) => c.toUpperCase());
  Icon.displayName = name;
  ICONS.push({ key, name, label, Icon });
  return Icon;
}

export const Task = icon(
  'task',
  t('Задача'),
  // галочка в квадрате
  <>
    <path d="M4 4h16v16H4z" />
    <path d="M8 12.5l2.75 2.75L16 10" />
  </>,
);
export const Check = icon(
  'check',
  t('Галочка: выбрано, сохранить'),
  <>
    <path d="M4.5 12.5l4.5 4.5L19.5 6.5" />
  </>,
);
export const Done = icon(
  'done',
  t('Выполнено'),
  <>
    <path d="M4.5 12.5l4.5 4.5L19.5 6.5" />
    {DOT}
  </>,
);
export const Note = icon(
  'note',
  t('Примечание'),
  <>
    <path d="M5 15.5l1-4L14.5 3 18 6.5 9.5 15z" />
    <path d="M12.5 5l3.5 3.5" />
    <path d="M4 19.5h11.5" />
    {DOT}
  </>,
);
export const Call = icon(
  'call',
  t('Звонок, телефон'),
  <>
    <path d="M4 5l1-1h4l1.5 4.5-2.5 2c1.3 2.5 3 4.2 5.5 5.5l2-2.5L20 15v4l-1 1C11 20 4 13 4 5z" />
  </>,
);
// звонки и переписка в ленте: трубка со стрелкой — направление
const HANDSET = <path d="M4 5l1-1h4l1.5 4.5-2.5 2c1.3 2.5 3 4.2 5.5 5.5l2-2.5L20 15v4l-1 1C11 20 4 13 4 5z" />;
export const CallIn = icon(
  'call-in',
  t('Входящий звонок'),
  <>
    {HANDSET}
    <path d="M20 4l-5 5M15 5v4h4" />
  </>,
);
export const CallOut = icon(
  'call-out',
  t('Исходящий звонок'),
  <>
    {HANDSET}
    <path d="M15 9l5-5M16 4h4v4" />
  </>,
);
export const CallMissed = icon(
  'call-missed',
  t('Пропущенный звонок'),
  <>
    {HANDSET}
    <path d="M15 4l5 5M20 4l-5 5" />
  </>,
);
export const Play = icon('play', t('Слушать'), <path d="M8 5l11 7-11 7z" />);
export const Pause = icon('pause', t('Пауза'), <path d="M8 5v14M16 5v14" />);
export const Chat = icon('chat', t('Открыть чат'), <path d="M4 5h16v11H9l-5 4z" />);
export const Send = icon(
  'send',
  t('Отправить'),
  <>
    <path d="M4 12L20 4l-4 16-4-6.5z" />
    <path d="M12 13.5L20 4" />
  </>,
);
export const Email = icon(
  'email',
  t('Письмо, почта'),
  <>
    <path d="M20 14V6H4v12h10.5" />
    <path d="M4 6l8 7 8-7" />
    {DOT}
  </>,
);
export const Contact = icon(
  'contact',
  t('Контакт'),
  <>
    <path d="M9 4h6v6H9z" />
    <path d="M5 20v-5.5h10" />
    {DOT}
  </>,
);
// контакты сделки — две фигуры в стиле «Контакта» (быстрое окно)
export const Contacts = icon(
  'contacts',
  t('Контакты сделки'),
  <>
    <path d="M6 5h5v5H6z" />
    <path d="M3 19v-5h11v5" />
    <path d="M14 4h5v5h-5" />
    <path d="M17 13h4v5" />
  </>,
);
export const Company = icon(
  'company',
  t('Компания'),
  <>
    <path d="M5 20V4h9v16H5" />
    <path d="M14 10h5v4.5" />
    <path d="M8 8h3M8 12h3M8 16h3" />
    {DOT}
  </>,
);
export const Important = icon(
  'important',
  t('Важное (флажок)'),
  <>
    <path d="M6 21V4h12l-3 4.5 3 4.5H6" />
  </>,
);
export const Pin = icon(
  'pin',
  t('Закрепить'),
  <>
    <path d="M9 4h6v6l3 3H6l3-3z" />
    <path d="M12 13v7" />
  </>,
);
export const Unpin = icon(
  'unpin',
  t('Открепить'),
  <>
    <path d="M9 4h6v6l3 3H6l3-3z" />
    <path d="M12 13v7" />
    <path d="M4 4l16 16" />
  </>,
);
export const Attach = icon(
  'attach',
  t('Файл к записи'),
  <>
    <path d="M15 8v8.5a3 3 0 0 1-6 0V6a2 2 0 0 1 4 0v9.5" />
  </>,
);
export const Undo = icon(
  'undo',
  t('Вернуть, сбросить, восстановить'),
  <>
    <path d="M5 9.5h10.5a4.5 4.5 0 0 1 0 9H9" />
    <path d="M8.5 6L5 9.5 8.5 13" />
  </>,
);
export const Search = icon(
  'search',
  t('Поиск'),
  // круглая лупа
  <>
    <circle cx="10.5" cy="10.5" r="6.5" />
    <path d="M15.25 15.25L20 20" />
  </>,
);
export const Add = icon(
  'add',
  t('Добавить'),
  <>
    <path d="M12 5v14M5 12h14" />
  </>,
);
export const Close = icon(
  'close',
  t('Закрыть, убрать'),
  <>
    <path d="M6 6l12 12M18 6L6 18" />
  </>,
);
// окно чата: свернуть в плашку и открыть сделку из окна
export const Minimize = icon(
  'minimize',
  t('Свернуть'),
  <>
    <path d="M6 17h12" />
  </>,
);
export const OpenOut = icon(
  'open-out',
  t('Открыть отдельно'),
  <>
    <path d="M8 6h10v10" />
    <path d="M18 6L6 18" />
  </>,
);
export const ChevronDown = icon(
  'chevron-down',
  t('Раскрыть'),
  <>
    <path d="M6 9.5l6 6 6-6" />
  </>,
);
export const ChevronRight = icon(
  'chevron-right',
  t('Перейти, дальше'),
  <>
    <path d="M9.5 6l6 6-6 6" />
  </>,
);
export const ChevronLeft = icon(
  'chevron-left',
  t('Назад по списку'),
  <>
    <path d="M14.5 6l-6 6 6 6" />
  </>,
);
export const Back = icon(
  'back',
  t('Назад'),
  <>
    <path d="M20 12H5" />
    <path d="M10.5 6.5L5 12l5.5 5.5" />
  </>,
);
export const Calendar = icon(
  'calendar',
  t('Срок, календарь'),
  <>
    <path d="M4 6h16v14H4z" />
    <path d="M4 10.5h16M8.5 3v5M15.5 3v5" />
  </>,
);
export const Tag = icon(
  'tag',
  t('Тег'),
  <>
    <path d="M4 4h8l8 8-8 8-8-8z" />
    {sq(7.25, 7.25)}
  </>,
);
export const Document = icon(
  'document',
  t('Документ, файл'),
  <>
    <path d="M14.5 20H6V4h8l4 4v6.5" />
    <path d="M9 11h6M9 15h4" />
    {DOT}
  </>,
);
export const Edit = icon(
  'edit',
  t('Изменить'),
  <>
    <path d="M12 4H4v16h16v-8" />
    <path d="M9 15l.75-3.5L17.5 3.75 20.25 6.5 12.5 14.25z" />
  </>,
);
export const Delete = icon(
  'delete',
  t('Удалить'),
  <>
    <path d="M4.5 7h15M9 7V4h6v3M6.5 7l1 13h9l1-13" />
  </>,
);
export const More = icon(
  'more',
  t('Ещё действия'),
  <>
    {sq(4, 10.75)}
    {sq(10.75, 10.75)}
    {sq(17.5, 10.75)}
  </>,
);
export const Copy = icon(
  'copy',
  t('Копировать'),
  <>
    <path d="M8 8h12v12H8z" />
    <path d="M16 4H4v12" />
  </>,
);
export const Menu = icon(
  'menu',
  t('Меню'),
  <>
    <path d="M4 6h16M4 12h16M4 18h16" />
  </>,
);
export const Board = icon(
  'board',
  t('Сделки, доска'),
  // стопка карточек
  <>
    <path d="M4 10.5h16V20H4z" />
    <path d="M5.5 7.25h13M7 4h10" />
  </>,
);
export const People = icon(
  'people',
  t('База: контакты, компании и файлы'),
  // шкаф картотеки
  <>
    <path d="M5 4h14v16H5zM5 9.5h14M5 14.5h14" />
    {sq(7.25, 5.5)}
    {sq(7.25, 10.75)}
    {sq(7.25, 16)}
  </>,
);
export const Report = icon(
  'report',
  t('Отчёты'),
  <>
    <path d="M4 4v16h16" />
    <path d="M8.5 16v-4M12.5 16V8M16.5 16v-6" />
  </>,
);
export const Settings = icon(
  'settings',
  t('Настройки'),
  // шестерёнка с полым квадратом в центре: контур Phosphor gear-six (MIT) по средней
  // линии, уменьшен до 17 единиц сетки; толщина линии пересчитана под масштаб, чтобы совпасть с остальными значками
  <>
    <g transform="translate(12 12) scale(0.0833) translate(-128 -128)">
      <path
        strokeWidth="13.5"
        strokeLinejoin="round"
        d="M130.05,206.11c-1.34,0-2.69,0-4,0L94,224a104.61,104.61,0,0,1-34.11-19.2l-.12-36c-.71-1.12-1.38-2.25-2-3.41L25.9,147.24a99.15,99.15,0,0,1,0-38.46l31.84-18.1c.65-1.15,1.32-2.29,2-3.41l.16-36A104.58,104.58,0,0,1,94,32l32,17.89c1.34,0,2.69,0,4,0L162,32a104.61,104.61,0,0,1,34.11,19.2l.12,36c.71,1.12,1.38,2.25,2,3.41l31.85,18.14a99.15,99.15,0,0,1,0,38.46l-31.84,18.1c-.65,1.15-1.32,2.29-2,3.41l-.16,36A104.58,104.58,0,0,1,162,224Z"
      />
    </g>
    <path d="M10 10h4v4h-4z" />
  </>,
);
export const Sliders = icon(
  'sliders',
  t('Настроить вид'),
  <>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <path d="M13 5h4v4h-4zM7 15h4v4H7z" />
  </>,
);
export const Moon = icon(
  'moon',
  t('Тёмная тема'),
  <>
    <path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z" />
  </>,
);
export const Sun = icon(
  'sun',
  t('Светлая тема'),
  <>
    <path d="M9 9h6v6H9z" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
  </>,
);
// «Авто»: квадрат, разделённый по диагонали на свет и тень
export const ThemeAuto = icon(
  'theme-auto',
  t('Тема как в системе'),
  <>
    <path d="M5 5h14v14H5z" />
    <path d="M19 5v14H5z" fill="currentColor" stroke="none" />
  </>,
);
export const Refresh = icon(
  'refresh',
  t('Обновить'),
  <>
    <path d="M19 12a7 7 0 0 1-12 5M5 12a7 7 0 0 1 12-5" />
    <path d="M17 3v4h-4M7 21v-4h4" />
  </>,
);
// «Входящие» в меню «Сделки»: лоток, куда приходят заявки
export const Inbox = icon(
  'inbox',
  t('Входящие заявки'),
  <>
    <path d="M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20" />
    <path d="M4 13.5 6.5 6h11l2.5 7.5V19H4z" />
  </>,
);
export const Download = icon(
  'download',
  t('Скачать, выгрузить'),
  <>
    <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M4 19.5h16" />
  </>,
);
export const Upload = icon(
  'upload',
  t('Загрузить'),
  <>
    <path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M4 19.5h16" />
  </>,
);
export const FileUpload = icon(
  'file-upload',
  t('Загрузить файл'),
  <>
    <path d="M14.5 20H6V4h8l4 4v6.5" />
    <path d="M12 17v-6M9.5 13.5L12 11l2.5 2.5" />
    {DOT}
  </>,
);
export const Reschedule = icon(
  'reschedule',
  t('Перенести срок'),
  <>
    <path d="M20 10.5V6H4v14h7" />
    <path d="M4 10.5h7M8.5 3v5M15.5 3v5" />
    <path d="M13 13h7.5v7.5H13z" />
    <path d="M16.75 15v2.25H19" />
  </>,
);
export const ArrowDown = icon(
  'arrow-down',
  t('Вниз, по убыванию'),
  <>
    <path d="M12 4v15M6.5 13.5L12 19l5.5-5.5" />
  </>,
);
export const ArrowUp = icon(
  'arrow-up',
  t('Вверх, по возрастанию'),
  <>
    <path d="M12 20V5M6.5 10.5L12 5l5.5 5.5" />
  </>,
);
export const Move = icon(
  'move',
  t('Перенести между этапами'),
  <>
    <path d="M4 8h15M15.5 4.5L19 8l-3.5 3.5M20 16H5M8.5 12.5L5 16l3.5 3.5" />
  </>,
);
export const Grip = icon(
  'grip',
  t('Потянуть, перетащить'),
  <>
    {sq(8.5, 5)}
    {sq(13, 5)}
    {sq(8.5, 10.75)}
    {sq(13, 10.75)}
    {sq(8.5, 16.5)}
    {sq(13, 16.5)}
  </>,
);
export const Show = icon(
  'show',
  t('Показать'),
  <>
    <path d="M3 12l4.5-5h9L21 12l-4.5 5h-9z" />
    {sq(10.5, 10.5, 3)}
  </>,
);
export const Hide = icon(
  'hide',
  t('Скрыть'),
  <>
    <path d="M3 12l4.5-5h9L21 12l-4.5 5h-9z" />
    <path d="M4 4l16 16" />
  </>,
);
export const List = icon(
  'list',
  t('Список'),
  <>
    <path d="M9 6h11M9 12h11M9 18h11" />
    {sq(4, 4.75)}
    {sq(4, 10.75)}
    {sq(4, 16.75)}
  </>,
);
export const Checklist = icon(
  'checklist',
  t('Список дел'),
  <>
    <path d="M11 6h9M11 12h9M11 18h9" />
    <path d="M4 6l1.75 1.75L8.5 5M4 12l1.75 1.75L8.5 11" />
    {sq(4.5, 16.75)}
  </>,
);
export const Columns = icon(
  'columns',
  t('Колонки'),
  <>
    <path d="M4 4h16v16H4zM9.5 4v16M14.5 4v16" />
  </>,
);
export const Layout = icon(
  'layout',
  t('Вид карточки'),
  <>
    <path d="M4 4h16v6H4zM4 13h7v7H4zM14 13h6v7h-6z" />
  </>,
);
export const SelectMode = icon(
  'select-mode',
  t('Выбрать несколько'),
  <>
    <path d="M20 12v8H4V4h11" />
    <path d="M8.5 11.5l3.5 3.5L20 6.5" />
  </>,
);
export const Cancel = icon(
  'cancel',
  t('Отказ, не выполнено'),
  <>
    <path d="M4 4h16v16H4z" />
    <path d="M9 9l6 6M15 9l-6 6" />
  </>,
);
export const Info = icon(
  'info',
  t('Пояснение'),
  <>
    <path d="M4 4h16v16H4z" />
    <path d="M12 11v5.5" />
    {sq(10.75, 7)}
  </>,
);
export const Warning = icon(
  'warning',
  t('Предупреждение'),
  <>
    <path d="M12 4l9 16H3z" />
    <path d="M12 10v4" />
    {sq(10.75, 16)}
  </>,
);
export const Bell = icon(
  'bell',
  t('Напоминания'),
  <>
    <path d="M6 16.5V10a6 6 0 0 1 12 0v6.5H4.5" />
    <path d="M10 20h3" />
    {DOT}
  </>,
);
export const BellOff = icon(
  'bell-off',
  t('Без напоминаний'),
  <>
    <path d="M6 16.5V10a6 6 0 0 1 12 0v6.5H4.5" />
    <path d="M10 20h3" />
    <path d="M4 4l16 16" />
  </>,
);
export const Logout = icon(
  'logout',
  t('Выйти'),
  <>
    <path d="M10 4H4v16h6" />
    <path d="M14 8l4 4-4 4M18 12H9" />
  </>,
);
export const Archive = icon(
  'archive',
  t('Архив'),
  <>
    <path d="M4 5h16v4H4z" />
    <path d="M5.5 9v11h13V9" />
    <path d="M10 13h4" />
  </>,
);
export const Unarchive = icon(
  'unarchive',
  t('Вернуть из архива'),
  <>
    <path d="M4 5h16v4H4z" />
    <path d="M5.5 9v11h13V9" />
    <path d="M12 18v-5M9.5 15.5L12 13l2.5 2.5" />
  </>,
);
export const Layers = icon(
  'layers',
  t('Несколько воронок'),
  <>
    <path d="M12 4l8 4-8 4-8-4z" />
    <path d="M4 12l8 4 8-4M4 16l8 4 8-4" />
  </>,
);
export const History = icon(
  'history',
  t('История'),
  <>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
    <path d="M4 4v4h4" />
    <path d="M12 8v4.5h3.5" />
  </>,
);
export const Merge = icon(
  'merge',
  t('Объединить'),
  <>
    <path d="M6 4v5l6 6v5M18 4v5l-6 6" />
  </>,
);
export const Globe = icon(
  'globe',
  t('Сайт, форма'),
  <>
    <path d="M4 12a8 8 0 1 0 16 0 8 8 0 0 0-16 0z" />
    <path d="M4 12h16M12 4c2.7 2.7 2.7 13.3 0 16M12 4c-2.7 2.7-2.7 13.3 0 16" />
  </>,
);
export const Share = icon(
  'share',
  t('Распределить'),
  <>
    <path d="M4 4h16v16H4z" />
    <path d="M12 4v8h8" />
  </>,
);
export const Tags = icon(
  'tags',
  t('Теги'),
  <>
    <path d="M4 6h7l7 7-6 6-8-8z" />
    <path d="M13 5l7 7" />
    {sq(6.75, 8.75)}
  </>,
);
export const Pipette = icon(
  'pipette',
  t('Свой цвет'),
  <>
    <path d="M14 4l6 6-2 2-6-6z" />
    <path d="M12.5 8.5L5 16v3h3l7.5-7.5" />
  </>,
);
export const Paint = icon(
  'paint',
  t('Цвет'),
  <>
    <path d="M19 4l1 1-8 8-1-1z" />
    <path d="M10.5 13.5L8 16v4H4v-4l2.5-2.5z" />
  </>,
);
export const Trigger = icon(
  'trigger',
  t('Автоматизация'),
  <>
    <path d="M13 3L5 13.5h6L10 21l8-10.5h-6z" />
  </>,
);

// форматы файлов (набор Phosphor light, MIT — https://phosphoricons.com): подпись формата на листе.
// Какой значок у файла — src/file-type.jsx
export const FileXls = icon(
  'file-xls',
  t('Таблица Excel'),
  <path d="M154 208a6 6 0 0 1-6 6h-28a6 6 0 0 1-6-6v-56a6 6 0 1 1 12 0v50h22a6 6 0 0 1 6 6m-62.52-60.89a6 6 0 0 0-8.36 1.39L68 169.67L52.88 148.5a6 6 0 1 0-9.76 7L60.63 180l-17.51 24.5a6 6 0 1 0 9.76 7L68 190.31l15.12 21.16A6 6 0 0 0 88 214a5.9 5.9 0 0 0 3.48-1.12a6 6 0 0 0 1.4-8.37L75.37 180l17.51-24.51a6 6 0 0 0-1.4-8.38M191 173.22c-10.85-3.13-13.41-4.69-13-7.91a6.59 6.59 0 0 1 2.88-5.08c5.6-3.79 17.65-1.83 21.44-.84a6 6 0 0 0 3.07-11.6c-2-.54-20.1-5-31.21 2.48a18.64 18.64 0 0 0-8.08 13.54c-1.8 14.19 12.26 18.25 21.57 20.94c12.12 3.5 14.77 5.33 14.2 9.76a6.85 6.85 0 0 1-3 5.34c-5.61 3.73-17.48 1.64-21.19.62a6 6 0 0 0-3.21 11.53a59.4 59.4 0 0 0 14.68 2c5.49 0 11.54-.95 16.36-4.14a18.89 18.89 0 0 0 8.31-13.81c2.01-15.66-12.91-19.97-22.82-22.83M42 112V40a14 14 0 0 1 14-14h96a6 6 0 0 1 4.24 1.76l56 56A6 6 0 0 1 214 88v24a6 6 0 1 1-12 0V94h-50a6 6 0 0 1-6-6V38H56a2 2 0 0 0-2 2v72a6 6 0 1 1-12 0m116-30h35.5L158 46.48Z" />,
  { filled: true },
);
export const FileDoc = icon(
  'file-doc',
  t('Документ Word'),
  <path d="M52 146H36a6 6 0 0 0-6 6v56a6 6 0 0 0 6 6h16a34 34 0 0 0 0-68m0 56H42v-44h10a22 22 0 0 1 0 44m168.15-5.46a6 6 0 0 1 .18 8.48A28.06 28.06 0 0 1 200 214c-16.54 0-30-15.25-30-34s13.46-34 30-34a28.06 28.06 0 0 1 20.33 9a6 6 0 0 1-8.66 8.3A16.23 16.23 0 0 0 200 158c-9.93 0-18 9.87-18 22s8.07 22 18 22a16.23 16.23 0 0 0 11.67-5.28a6 6 0 0 1 8.48-.18M128 146c-16.54 0-30 15.25-30 34s13.46 34 30 34s30-15.25 30-34s-13.46-34-30-34m0 56c-9.93 0-18-9.87-18-22s8.07-22 18-22s18 9.87 18 22s-8.07 22-18 22m-80-84a6 6 0 0 0 6-6V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v18a6 6 0 0 0 12 0V88a6 6 0 0 0-1.76-4.24l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v72a6 6 0 0 0 6 6m110-71.52L193.52 82H158Z" />,
  { filled: true },
);
export const FilePdf = icon(
  'file-pdf',
  t('PDF'),
  <path d="M222 152a6 6 0 0 1-6 6h-26v20h18a6 6 0 0 1 0 12h-18v18a6 6 0 0 1-12 0v-56a6 6 0 0 1 6-6h32a6 6 0 0 1 6 6M90 172a26 26 0 0 1-26 26H54v10a6 6 0 0 1-12 0v-56a6 6 0 0 1 6-6h16a26 26 0 0 1 26 26m-12 0a14 14 0 0 0-14-14H54v28h10a14 14 0 0 0 14-14m84 8a34 34 0 0 1-34 34h-16a6 6 0 0 1-6-6v-56a6 6 0 0 1 6-6h16a34 34 0 0 1 34 34m-12 0a22 22 0 0 0-22-22h-10v44h10a22 22 0 0 0 22-22M42 112V40a14 14 0 0 1 14-14h96a6 6 0 0 1 4.25 1.76l56 56A6 6 0 0 1 214 88v24a6 6 0 0 1-12 0V94h-50a6 6 0 0 1-6-6V38H56a2 2 0 0 0-2 2v72a6 6 0 0 1-12 0m116-30h35.52L158 46.48Z" />,
  { filled: true },
);
export const FilePng = icon(
  'file-png',
  t('Картинка PNG'),
  <path d="M60 146H44a6 6 0 0 0-6 6v56a6 6 0 0 0 12 0v-10h10a26 26 0 0 0 0-52m0 40H50v-28h10a14 14 0 0 1 0 28m162 14.87a6 6 0 0 1-1.67 4.15A28.06 28.06 0 0 1 200 214c-16.54 0-30-15.25-30-34s13.46-34 30-34a27.43 27.43 0 0 1 15.36 4.77a6 6 0 0 1-6.72 9.95A15.25 15.25 0 0 0 200 158c-9.93 0-18 9.87-18 22s8.07 22 18 22a15.75 15.75 0 0 0 10-3.73V190h-2a6 6 0 0 1 0-12h8a6 6 0 0 1 6 6ZM154 152v56a6 6 0 0 1-4.17 5.71a5.8 5.8 0 0 1-1.83.29a6 6 0 0 1-4.88-2.51L114 170.72V208a6 6 0 0 1-12 0v-56a6 6 0 0 1 10.88-3.49L142 189.28V152a6 6 0 0 1 12 0M48 118a6 6 0 0 0 6-6V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v18a6 6 0 0 0 12 0V88a6 6 0 0 0-1.76-4.24l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v72a6 6 0 0 0 6 6m110-71.52L193.52 82H158Z" />,
  { filled: true },
);
export const FileJpg = icon(
  'file-jpg',
  t('Фото JPG'),
  <path d="M120 146h-16a6 6 0 0 0-6 6v56a6 6 0 0 0 12 0v-10h10a26 26 0 0 0 0-52m0 40h-10v-28h10a14 14 0 0 1 0 28m94-2v16.87a6 6 0 0 1-1.67 4.15A28.06 28.06 0 0 1 192 214c-16.54 0-30-15.25-30-34s13.46-34 30-34a27.43 27.43 0 0 1 15.36 4.77a6 6 0 0 1-6.72 9.95A15.25 15.25 0 0 0 192 158c-9.93 0-18 9.87-18 22s8.07 22 18 22a15.75 15.75 0 0 0 10-3.73V190h-2a6 6 0 0 1 0-12h8a6 6 0 0 1 6 6M78 152v38a24 24 0 0 1-48 0a6 6 0 0 1 12 0a12 12 0 0 0 24 0v-38a6 6 0 0 1 12 0m134.24-68.24l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v72a6 6 0 0 0 12 0V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v18a6 6 0 0 0 12 0V88a6 6 0 0 0-1.76-4.24M158 82V46.48L193.52 82Z" />,
  { filled: true },
);
export const FileCsv = icon(
  'file-csv',
  t('Таблица CSV'),
  <path d="M46 180c0 12.13 8.07 22 18 22a16.24 16.24 0 0 0 11.67-5.28a6 6 0 0 1 8.66 8.3A28.06 28.06 0 0 1 64 214c-16.54 0-30-15.25-30-34s13.46-34 30-34a28.06 28.06 0 0 1 20.33 9a6 6 0 0 1-8.66 8.3A16.23 16.23 0 0 0 64 158c-9.93 0-18 9.86-18 22m81.05-6.77c-10.86-3.13-13.41-4.69-13-7.91a6.59 6.59 0 0 1 2.88-5.08c5.6-3.79 17.66-1.82 21.45-.84a6 6 0 0 0 3.06-11.6c-2-.53-20.1-5-31.21 2.48a18.61 18.61 0 0 0-8.08 13.54c-1.8 14.19 12.26 18.25 21.57 20.94c12.12 3.5 14.78 5.33 14.2 9.76a6.85 6.85 0 0 1-3 5.34c-5.61 3.73-17.48 1.64-21.19.62a6 6 0 0 0-3.25 11.52a59.4 59.4 0 0 0 14.68 2c5.49 0 11.54-.95 16.36-4.14a18.89 18.89 0 0 0 8.31-13.81c2.01-15.66-12.91-19.97-22.78-22.83Zm83-26.88a6 6 0 0 0-7.67 3.63L188 190.15L173.65 150a6 6 0 1 0-11.3 4l20 56a6 6 0 0 0 11.3 0l20-56a6 6 0 0 0-3.65-7.66ZM214 88v24a6 6 0 1 1-12 0V94h-50a6 6 0 0 1-6-6V38H56a2 2 0 0 0-2 2v72a6 6 0 1 1-12 0V40a14 14 0 0 1 14-14h96a6 6 0 0 1 4.24 1.76l56 56A6 6 0 0 1 214 88m-20.49-6L158 46.48V82Z" />,
  { filled: true },
);
export const FilePpt = icon(
  'file-ppt',
  t('Презентация'),
  <path d="M222 152a6 6 0 0 1-6 6h-14v50a6 6 0 0 1-12 0v-50h-14a6 6 0 0 1 0-12h40a6 6 0 0 1 6 6M90 172a26 26 0 0 1-26 26H54v10a6 6 0 0 1-12 0v-56a6 6 0 0 1 6-6h16a26 26 0 0 1 26 26m-12 0a14 14 0 0 0-14-14H54v28h10a14 14 0 0 0 14-14m80 0a26 26 0 0 1-26 26h-10v10a6 6 0 0 1-12 0v-56a6 6 0 0 1 6-6h16a26 26 0 0 1 26 26m-12 0a14 14 0 0 0-14-14h-10v28h10a14 14 0 0 0 14-14M42 112V40a14 14 0 0 1 14-14h96a6 6 0 0 1 4.25 1.76l56 56A6 6 0 0 1 214 88v24a6 6 0 0 1-12 0V94h-50a6 6 0 0 1-6-6V38H56a2 2 0 0 0-2 2v72a6 6 0 0 1-12 0m116-30h35.52L158 46.48Z" />,
  { filled: true },
);
export const FileZip = icon(
  'file-zip',
  t('Архив'),
  <path d="M184 146h-16a6 6 0 0 0-6 6v56a6 6 0 0 0 12 0v-10h10a26 26 0 0 0 0-52m0 40h-10v-28h10a14 14 0 0 1 0 28m-50-34v56a6 6 0 0 1-12 0v-56a6 6 0 0 1 12 0m-40 56a6 6 0 0 1-6 6H56a6 6 0 0 1-5.21-9l26.87-47H56a6 6 0 0 1 0-12h32a6 6 0 0 1 5.21 9l-26.87 47H88a6 6 0 0 1 6 6M212.24 83.76l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v72a6 6 0 0 0 12 0V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v18a6 6 0 0 0 12 0V88a6 6 0 0 0-1.76-4.24M158 82V46.48L193.52 82Z" />,
  { filled: true },
);
export const FileTxt = icon(
  'file-txt',
  t('Текстовый файл'),
  <path d="M48 118a6 6 0 0 0 6-6V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v18a6 6 0 0 0 12 0V88a6 6 0 0 0-1.76-4.24l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v72a6 6 0 0 0 6 6m110-71.52L193.52 82H158Zm-5.12 109L135.37 180l17.51 24.51a6 6 0 1 1-9.76 7L128 190.32l-15.12 21.17a6 6 0 0 1-9.76-7L120.63 180l-17.51-24.51a6 6 0 1 1 9.76-7L128 169.68l15.12-21.17a6 6 0 0 1 9.76 7ZM90 152a6 6 0 0 1-6 6H70v50a6 6 0 0 1-12 0v-50H44a6 6 0 0 1 0-12h40a6 6 0 0 1 6 6m128 0a6 6 0 0 1-6 6h-14v50a6 6 0 0 1-12 0v-50h-14a6 6 0 0 1 0-12h40a6 6 0 0 1 6 6" />,
  { filled: true },
);
export const FileImage = icon(
  'file-image',
  t('Картинка'),
  <path d="M109 148.67a6 6 0 0 0-10 0L76.46 182.5l-11.41-17.74a6 6 0 0 0-10.1 0l-36 56A6 6 0 0 0 24 230h128a6 6 0 0 0 5-9.33ZM35 218l25-38.9l11.32 17.6a6 6 0 0 0 10 .08l22.64-34L140.79 218ZM212.24 83.76l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v88a6 6 0 0 0 12 0V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v122a2 2 0 0 1-2 2h-8a6 6 0 0 0 0 12h8a14 14 0 0 0 14-14V88a6 6 0 0 0-1.76-4.24M158 46.48L193.52 82H158Z" />,
  { filled: true },
);
export const FileOther = icon(
  'file-other',
  t('Файл'),
  <path d="m212.24 83.76l-56-56A6 6 0 0 0 152 26H56a14 14 0 0 0-14 14v176a14 14 0 0 0 14 14h144a14 14 0 0 0 14-14V88a6 6 0 0 0-1.76-4.24M158 46.48L193.52 82H158ZM200 218H56a2 2 0 0 1-2-2V40a2 2 0 0 1 2-2h90v50a6 6 0 0 0 6 6h50v122a2 2 0 0 1-2 2" />,
  { filled: true },
);
// знак Telegram (самолётик из круглого логотипа «Поддержать проект», сетка 48 → 256): кнопка «Помощь с настройкой»
export const Telegram = icon(
  'telegram',
  t('Telegram'),
  <path
    transform="translate(-61 -78) scale(8)"
    d="M10.9 23.4 34.6 14.3c1.1-.4 2.1.3 1.7 1.9l-4 19c-.3 1.4-1.1 1.7-2.3 1.1l-6.2-4.6-3 2.9c-.3.3-.6.6-1.3.6l.4-6.3 11.5-10.4c.5-.4-.1-.7-.8-.3l-14.2 9-6.1-1.9c-1.3-.4-1.4-1.3.3-1.9z"
  />,
  { filled: true },
);

// знаки мессенджеров в цвет канала: трубка и самолётик вырезаны из знака, цвет — токены
// --brand-whatsapp и --brand-telegram через класс comms-brand-*; рисунок 24 растянут на сетку 256
export const Whatsapp = icon(
  'whatsapp',
  t('WhatsApp'),
  <path
    transform="scale(10.6667)"
    fillRule="evenodd"
    d="M12 2.5a9.5 9.5 0 0 0-8.2 14.3L2.5 21.5l4.8-1.3A9.5 9.5 0 1 0 12 2.5zM8.6 7.2c.3-.3.7-.3.9 0l1.2 1.7c.2.3.2.6 0 .9l-.6.8c.6 1.3 1.6 2.3 2.9 2.9l.8-.6c.3-.2.6-.2.9 0l1.7 1.2c.3.2.3.6 0 .9l-.7.8c-.5.5-1.3.7-2 .4-2.6-1-4.6-3-5.6-5.6-.3-.7-.1-1.5.4-2z"
  />,
  { filled: true },
);
export const TelegramBrand = icon(
  'telegram-brand',
  t('Telegram'),
  <path
    transform="scale(10.6667)"
    fillRule="evenodd"
    d="M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20zM6.2 11.7l10.3-4c.5-.2.9.1.8.8l-1.8 8.3c-.1.6-.5.7-1 .5l-2.7-2-1.3 1.3c-.1.1-.3.3-.6.3l.2-2.8 5-4.6c.2-.2 0-.3-.3-.1l-6.2 3.9-2.7-.8c-.6-.2-.6-.6.1-.8z"
  />,
  { filled: true },
);
