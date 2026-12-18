# API

[← Документация](../README.md) · [Разработчикам](README.md)

У CRM три слоя HTTP API.

| Слой      | Путь       | Вход                   | Для кого                                                   |
| --------- | ---------- | ---------------------- | ---------------------------------------------------------- |
| Внутренний | `/api/…`  | cookie сессии          | интерфейс CRM                                              |
| Интеграции | `/api/v1/…` | `Authorization: Bearer` | сайты, n8n, Make: заявки, чтение сделок, смена этапа     |
| API v4 | `/api/v4/…` | `Authorization: Bearer`, право `crm:read` | отчёты и скрипты под API v4; только чтение |

Справочники: [INTEGRATIONS.md](../INTEGRATIONS.md) — `/api/v1` и вебхуки, [API_V4.md](../API_V4.md) — `/api/v4`.

## Внутренний API

Обслуживает интерфейс и может меняться вместе с ним без объявления. Для внешних систем — `/api/v1` и `/api/v4`.

**Общие правила:**

- тело запроса и ответа — JSON; ошибка — код 4xx и `{ "error": "текст для человека" }`;
- запросы на изменение принимаются только с того же сайта (`Origin`, `Sec-Fetch-Site`);
- списки отдаются страницами: `limit` и `offset` в запросе, общее число — в заголовке `X-Total-Count`;
- действие, которое можно отменить, возвращает `{ undo: { token, label } }`; отмена — `POST /api/undo/:token`;
- права: объявление на маршруте (`need('deals.edit')`, `signedIn`), проверка внутри — `can(req, код)`, видимость записей — в выборке.

**Разделы** (`server/routes/`):

| Файл                 | Что обслуживает                                                        |
| -------------------- | ---------------------------------------------------------------------- |
| `auth.js`            | `/api/status`, `/api/setup`, вход и выход                              |
| `deals.js`           | сделки, их контакты, примечания, коммуникации, перенос, копия, удаление |
| `contacts.js`        | контакты, компании, их примечания, корзина записей                     |
| `tasks.js`           | задачи                                                                 |
| `pipelines.js`       | воронки, этапы, триггеры                                               |
| `deal-settings.js`   | поля карточек, сохранённые фильтры, колонки, причины отказа, теги       |
| `custom-fields.js`   | свои поля, порядок и показ полей сделки                                |
| `inbox.js`           | Входящие, веб-формы, публичный приём заявок                       |
| `entities-bulk.js`   | массовые действия со списками                                          |
| `files.js`           | вложения                                                               |
| `search.js`          | общий поиск                                                            |
| `import-export.js`   | CSV                                                                    |
| `reports.js`         | отчёты и дашборды                                                      |
| `duplicates.js`      | дубли и слияние                                                        |
| `users.js`           | сотрудники и группы                                                    |
| `undo.js`            | отмена действий                                                        |
| `maintenance.js`     | уведомления и обслуживание                                             |

## Как добавить маршрут

1. Найдите файл раздела в `server/routes/` и допишите маршрут в его `register…Routes(app)`.
2. Право — первым обработчиком: `need('deals.edit')`, `needAny(…)`, `signedIn` (запись гостю закрыта) или `personal`
   (личная запись вошедшего: его настройки, фильтры, отчёты; её может и гость) — `server/access/route-access.js`,
   подробно — [access.md](access.md).
3. Проверьте данные помощниками из `core.js` (`required`, `value`, `int`, `priceValue`, `phoneValue`, `emailValue`)
   и верните `fail(res, 400, 'Понятный текст')` при ошибке.
4. Видимость: `seeRecord`, `dealScopeSql(req)`, `entityListSql(req, …)` и т. п. из `server/access/policy.js`. Чужая запись — 404, без прав на действие — 403.
5. Запись — в `db.transaction()`, с историей (`event`, `entityEvent`, `logEntityChanges`).
6. Список — страницами через `server/paging.js`.
7. Тест в `tests/`: сервер поднимается на временной базе, см. `tests/contact-phones.test.js`.

## API v4

`server/api-v4.js`, только чтение. Ответы: `_embedded`, `_links`, `custom_fields_values`,
время в Unix-секундах. Расширения: `GET /api/v4/today/history` (журнал изменений),
`GET /api/v4/today/aggregate` (число и сумма с группировкой) и `GET /api/v4/today/communications` (звонки и переписка,
запросы — `server/comms/list.js`, тесты — `tests/mcp-communications.test.js`). Тесты — `tests/api-v4.test.js`,
`tests/report-api.test.js`.

Телефоны контакта: поле `PHONE`, мобильный с `enum_code: MOB`, рабочий с `WORK`.

## Бюджет сделки

`deals.price` — целое неотрицательное число, рубли без копеек; проверка — `priceValue()` в `core.js`. Имя одно
везде: колонка базы, внутренний API (`price`, фильтр `priceFrom` / `priceTo`, сортировка `sort=price`), `/api/v1`,
вебхуки и `/api/v4` (`price`, фильтр `filter[price][from|to]`). Суммы бюджетов (колонки доски, аналитика, отчёты)
называются `amount`: это отдельные цифры.
