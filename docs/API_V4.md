# API v4 today CRM

API v4 совпадает по формату с API v4 amoCRM: готовую интеграцию переключают сменой адреса и ключа.

Чтение, плюс запись своих полей (раздел «Запись своих полей» ниже). Ключ создаётся в «Настройки → Интеграции» с правом «Читать всё в формате API v4» (`crm:read`)
и передаётся как `Authorization: Bearer tcrm_…`. Скрипты и отчёты, написанные под API v4, переходят сменой адреса
на `https://<адрес CRM>/api/v4` и ключа.

Записи отбирает тот же код, что и экраны CRM: сделки — `server/deal-query.js`, задачи — `server/task-query.js`,
контакты и компании — `server/entity-query.js`, заявки — `server/inbox-query.js`, журнал — `server/history-query.js`.
Поэтому одинаковый фильтр или поиск даёт в API те же записи, что на экране; это проверяет `tests/report-api.test.js`.
Общий ключ интеграции читает всё, как администратор. Личный ключ сотрудника (раздел ниже) читает и пишет только то, что
видит и может сам сотрудник.

## Запросы

| Запрос | Что отдаёт |
|---|---|
| `GET /api/v4/account?with=task_types,users_groups` | название, типы задач, группы |
| `GET /api/v4/users`, `/users/{id}` | пользователи |
| `GET /api/v4/leads/pipelines`, `/leads/pipelines/{id}`, `/leads/pipelines/{id}/statuses` | воронки и этапы; воронка в архиве — `is_archive: true`, главная — первая неархивная |
| `GET /api/v4/leads` | сделки: `filter[id][]`, `filter[pipeline_id][]`, `filter[statuses][i][pipeline_id|status_id]`, `filter[responsible_user_id][]`, `filter[created_by][]`, `filter[updated_by][]`, `filter[price][from|to]`, `filter[created_at|updated_at|closed_at][from|to]`, `query`, `order[…]`, `with=contacts,stage_times,loss_reason,only_deleted`; фильтры доски — ниже |
| `GET /api/v4/leads/{id}` | одна сделка; `with=communications` — последние 30 звонков, сообщений и писем (ниже) |
| `GET /api/v4/events` | события сделок (типы ниже): `filter[type]`, `filter[entity]=lead`, `filter[entity_id][]`, `filter[created_by][]`, `filter[created_at][from|to]`, `filter[value_after|value_before][leads_statuses][i][pipeline_id|status_id]`, `order[created_at]=asc` |
| `GET /api/v4/leads/loss_reasons` | причины отказа; `is_hidden` — причина скрыта из выбора |
| `GET /api/v4/{leads|contacts|companies}/tags` | теги, которые стоят на записях; `query` — часть названия |
| `GET /api/v4/{leads|contacts|companies}/notes`, `/{…}/{id}/notes` | примечания: `filter[entity_id][]`, `filter[note_type][]`, `filter[updated_at][from|to]` |
| `GET /api/v4/tasks` | задачи: `filter[entity_type]`, `filter[entity_id][]`, `filter[is_completed]`, `filter[responsible_user_id][]`, `filter[created_at][from|to]`, `with=only_deleted,checklist`; фильтры экрана задач — ниже |
| `GET /api/v4/contacts`, `/contacts/{id}`, `/companies`, `/companies/{id}` | телефоны и почты в `custom_fields_values` с кодами `PHONE`, `EMAIL`; у контакта в `PHONE` мобильный — `enum_code: MOB`, рабочий — `WORK`; `with=leads,only_deleted`; `filter[id][]`, `filter[responsible_user_id][]` (или `unassigned`), `filter[tags][]`, `filter[preset]=no_tasks|overdue|no_deals`, `filter[created_at][from|to]`; `query` — как поиск списка «Контакты и компании» |
| `GET /api/v4/leads/unsorted` | Неразобранное: `filter[pipeline_id][]`, `filter[state]=pending|suspicious|accepted|rejected|all` (по умолчанию `pending`; `suspicious` — заявки «под подозрением», причина в `suspicious`, повторы за 10 минут в `repeats`), `filter[source]`, `filter[created_at|resolved_at][from|to]`, `query` (телефон в любом написании, как у контактов), `order[created_at]` |
| `GET /api/v4/today/history` | журнал изменений сделок, контактов и компаний (строки ленты): `filter[entity_type]`, `filter[entity_id][]`, `filter[pipeline_id][]`, `filter[created_by][]`, `filter[created_at][from|to]`, `query` |
| `GET /api/v4/today/aggregate` | число и сумма по группам при любом фильтре — ниже |
| `GET /api/v4/today/communications` | звонки, сообщения и письма — ниже |
| `GET /api/v4/{leads|contacts|companies}/custom_fields` | дополнительные поля |

Время в unix-секундах (UTC), страницы `page` и `limit` (до 250, у событий до 100), ссылки `_links.next`,
пустой список — ответ 204 без тела. `with_total=1` у сделок, задач, контактов и компаний добавляет `_total_items` —
сколько записей под фильтром всего; у Неразобранного и журнала он есть всегда.

## Запись своих полей

Ключ с правом «Записывать свои поля сделок, контактов и компаний» (`fields:write`) меняет значения своих полей, в том
числе с отметкой «Только из API» (личный ключ сотрудника такие поля пропускает, см. ниже). Формат:

| Запрос | Тело |
|---|---|
| `PATCH /api/v4/leads/{id}`, `/contacts/{id}`, `/companies/{id}` | `{"custom_fields_values": [{"field_id": 12, "values": [{"value": "87"}]}]}` |
| `PATCH /api/v4/leads`, `/contacts`, `/companies` | `[{"id": 1, "custom_fields_values": [...]}, …]` — до 50 записей, всё или ничего |

Пустой `values` (или `null`) стирает значение. Проверки — как в интерфейсе: число, дата `ГГГГ-ММ-ДД`, ссылка
с `http(s)://`, вариант из списка; ошибка — `400` с текстом в `detail`, нет записи — `404`. Каждая правка попадает
в журнал записи с именем ключа: «Поле «Скоринг» изменено через API («Скрипт»)». Остальные свойства записи
(название, этап, ответственный) через этот запрос не меняются.

## Личный ключ сотрудника

Сотрудник выпускает ключ себе в «Настройки → Ключи API и MCP» (вид «API» или «MCP»); ключ начинается с `tcrm_` и
передаётся так же, `Authorization: Bearer tcrm_…`. Действует, пока его не отозвали, сотрудник включён и роль даёт право
на ключ. Ответ строится от имени владельца:

- Видимость и скрытие полей — как в интерфейсе у этого сотрудника: свои сделки, сделки отдела или назначенных воронок;
  контакты и компании видимых сделок; телефоны и почты без права «контактные данные» пустые; номер связанной записи,
  которую владелец не видит, приходит `null`.
- Запись, которой владелец не видит, отвечает `404`, как несуществующая (общий ключ получает `204`). Права
  роли решают, что доступно: журнал, события и примечания требуют «Примечания и история» (`see.notes`), отчёты
  (`/today/report`, `/report/compare`, `/reaction`) — права своих вкладок отчётов. Нехватка права — `403`.
- Запись (`PATCH` полей) — только в видимые записи и по праву «Править» роли. Поле, скрытое от роли, и поле «Только
  из API» пропускаются молча: остальные поля сохраняются, ответ про пропуск не сообщает. Поле «Только из API» пишет
  только общий ключ интеграции. Область `fields:write` личному ключу не нужна.
- Действие остаётся в журнале сделки от имени сотрудника с пометкой «через API» или «через MCP».
- Агентам с поддержкой MCP CRM отвечает по адресу `/api/mcp` (ключ вида MCP, те же права и журнал); устройство — в
  [dev/mcp.md](dev/mcp.md), подключение — в [admin/mcp.md](admin/mcp.md).
- Заказать ключ, сменить свой пароль и править настройки CRM (сотрудники, роли, интеграции, обслуживание) по ключу
  нельзя: `403 «Это действие — только из браузера»`.
- Неверный или отозванный ключ — `401 «Ключ не действует»` на любой адрес `/api`.

Общий ключ интеграции работает без изменений: области, чтение всего, записи от имени ключа.

## Фильтры экранов

Кроме фильтров API v4, списки понимают фильтры экранов CRM:

- Сделки, как доска: `filter[tags][]` (любой из тегов), `filter[sources][]`, `filter[custom_fields][<id поля>]`
  (текст — «содержит», `[]` — одно из значений), `filter[tasks]=none|open|overdue`,
  `filter[preset]=open|won|lost|noTasks|overdue`, `filter[name]`, `filter[contact_id][]` (основной или привязан),
  `filter[company_id][]`, `filter[closed_at][from|to]` — дата закрытия (последний переход на «успешно» или «отказ»).
  `query` ищет как строка «Поиск и фильтр»: сделка и её поля, контакты, компания, примечания, письма и звонки.
  `order[…]` кроме `id`, `created_at`, `updated_at` понимает сортировку списка: `price`, `name`, `status_id`,
  `pipeline_id`, `responsible_user_id`, `source`, `loss_reason`, `tags`, `contact`, `company`.
  Без `filter[pipeline_id]` — все воронки, и архивные тоже.
- Задачи, как экран задач: `filter[state]=open|overdue|done|all`, `filter[id][]`, `filter[created_by][]`,
  `filter[pipeline_id][]`, `filter[status_id]`, `filter[task_type][]`, `filter[is_important]=1`,
  `filter[complete_till][from|to]` (срок), `filter[completed_at][from|to]`; `query` — по задаче, сделке, контакту,
  компании, ответственному. Задачи удалённых сделок, контактов и компаний не видны, как на экране.

## Подсчёт с группировкой

`GET /api/v4/today/aggregate?entity=leads|tasks|contacts|companies|unsorted&group_by[]=…` и те же `filter[…]` и
`query`, что у списка этой сущности. Ответ — группы с числом записей (`count`), у сделок ещё `price_sum`, `price_avg`,
`price_min`, `price_max`; `_total` — итог по всему фильтру; `_total_groups` и `_has_more` — сколько групп всего
и есть ли следующая страница (`page`, `limit` — по умолчанию 500, до 5000). До трёх группировок.

| Сущность | Группировки |
|---|---|
| `leads` | `status_id`, `pipeline_id`, `status_kind`, `responsible_user_id`, `created_by`, `updated_by`, `source`, `loss_reason`, `company_id`, `contact_id`, `tag`, `custom_field_<id>`, `created_*`, `updated_*`, `closed_*` |
| `tasks` | `responsible_user_id`, `created_by`, `task_type`, `is_completed`, `is_overdue`, `is_important`, `entity_type`, `lead_id`, `pipeline_id`, `status_id`, `created_*`, `complete_till_*`, `completed_*` |
| `contacts`, `companies` | `responsible_user_id`, `company_id` (у контактов), `tag`, `custom_field_<id>`, `created_*` |
| `unsorted` | `pipeline_id`, `status`, `source`, `resolved_by`, `lead_id`, `created_*`, `resolved_*` |

`*` — `day`, `week` (понедельник недели), `month`, `quarter`, `year` по часовому поясу `tz_offset` в минутах
(по умолчанию 180, Москва). По `tag` запись попадает в группу каждого своего тега, поэтому сумма групп бывает больше
итога; теги в разном регистре — разные группы, как записаны. Пример: выручка по менеджерам и месяцам закрытия —
`entity=leads&group_by[]=responsible_user_id&group_by[]=closed_month&filter[preset]=won`.

## Особенности

- У каждой воронки свои этапы «успешно» и «не реализовано» со своими id; общих 142 и 143 нет. Тип этапа — в поле `kind`
  (`active`, `won`, `lost`) у этапа и в `status_kind` у сделки.
- Сделка хранит причину отказа текстом (`loss_reason`). `loss_reason_id` — id причины из справочника с тем же
  названием без учёта регистра; если такой в справочнике нет, `null`.
- Теги — текст, у тега `id` и `color` всегда `null`.
- Типы примечаний: `common`, `call_in`/`call_out`, `attachment`; записанные сообщения и письма —
  `message_in`/`message_out` и `email_in`/`email_out`. У звонков и писем id сдвинуты на 1 000 000 000,
  у файлов на 2 000 000 000, чтобы не пересекались с заметками. У контактов и компаний — `common` и `attachment`.
- Объединённые дубли пропадают из выдачи: всё связанное с ними переехало к главной записи.
- Удалённые записи («Корзина») в выдачу не попадают; после восстановления возвращаются с прежним id. Корзину
  отдельно отдаёт `with=only_deleted` у сделок, задач, контактов и компаний.
- События — только сделок: `lead_added`, `lead_status_changed`, `sale_field_changed` (сумма),
  `entity_responsible_changed`, `name_field_changed`, `entity_tag_added` / `entity_tag_deleted`,
  `entity_linked` / `entity_unlinked` (основной контакт и компания), `lead_deleted` / `lead_restored`,
  `custom_field_{id}_value_changed` (фильтр `custom_field_value_changed` — все доп. поля). Своё: `loss_reason_changed`.
  id события строкой: `sh<номер>` — этап, `fh<номер>` — поле, с буквой на конце, если одна правка дала два события
  (теги добавлены и убраны, контакт сменён). Поэтому на странице событий бывает чуть больше, чем `limit`.
- Правки полей записываются; из прежней CRM перенесена только история этапов.
- Фильтр `filter[value_after|value_before][leads_statuses]` оставляет только события этапов.
- Запись через этот API не работает. Для записи остаются `/api/v1` (заявки, смена этапа) и вебхуки.

## Расширения

Адреса `/api/v4/today/…` отвечают и по прежнему имени `/api/v4/opencrm/…`.

- `GET /api/v4/today/communications` — звонки, сообщения и письма, только чтение, нужно право «Примечания и история».
  Отбор по одной записи: `filter[lead_id]` (сделка), `filter[contact_id]` (контакт, во всех видимых сделках) или
  `filter[unsorted_id]` (заявка «Входящих», с разделом «Входящие»); чужая и несуществующая запись — `404`. Без записи —
  за период: `filter[created_at][from]` обязателен, `[to]` по желанию (без него — до сейчас), период не длиннее 31 дня.
  `filter[kind]=call|message|email`. Новые сверху, до 100 на странице (`limit`, по умолчанию 50); следующая страница —
  `cursor` из `_page.next_cursor` с тем же отбором или `_links.next`. Курсор непрозрачный: подписан и зашифрован
  секретом CRM, курсор другого отбора, правленый или чужой — `400`. По сделке, заявке и контакту в `_page` есть
  и `next_before_id` — номер последней строки, `before_id` принимает только номер видимой строки. За период запрос
  читает не больше 5000 строк: если страница не набралась, ответ короче `limit` или пустой (код `200`), а в `_page`
  стоит `next_cursor` — продолжайте, пока он есть. Номера прочитанных чужих строк в ответ не попадают: за период
  `next_before_id` всегда `null`. Строка: `id`, `kind`, `direction`, `channel`, `status`, `created_at`, `duration_sec`, `subject`,
  `text`, `peer` (собеседник), `error`, `has_recording`, `files` (`name`, `mime`, `size`), `is_important`, `created_by`,
  `reply_to_id`, `seen_at`, `integration_name`, `lead_id`, `unsorted_id`, `contact_id`. Адрес записи звонка и ссылки
  сервиса в ответ не входят ни при каких правах. Без права «Контакты: телефоны и почты» собеседник и номера в тексте —
  «скрыто», без права «Файлы» список `files` пуст.
- `with=communications` у одной сделки (`/leads/{id}`): `_embedded.communications` — последние 30 строк в том же виде
  и `communications_next_before_id` — курсор для `today/communications?filter[lead_id]=…&before_id=…` (`null`, если
  раньше ничего нет). В списке сделок переписка не собирается.

- `with=stage_times` у сделок: `_embedded.stage_path` — путь по этапам с входом, выходом, секундами
  (`seconds` календарные, `business_seconds` в рабочие часы) и `next_status_id` — куда сделка ушла;
  `_embedded.stage_times` — сумма времени и число заходов по каждому этапу. У каждой сделки есть `status_entered_at` —
  когда она попала на текущий этап.
- Рабочие часы — из «Отчёты → Настройка отчётов» (дни недели, начало и конец дня, по Москве). Праздники не учитываются.
- `filter[pipeline_id]` у событий — события сделок, которые сейчас в этой воронке.
- У примечаний: `params.attachments` — файлы, прикреплённые к заметке или сообщению (`id`, `original_name`, `file_size`,
  `mime_type`); `is_pinned` — заметка сделки закреплена; `is_important` — звонок или сообщение помечены важными.
- У задач `is_important` — важная задача.
- `with=checklist` у задач: `_embedded.checklist` — пункты чек-листа задачи по порядку: `id`, `text`, `is_done`,
  `done_at` (unix-секунды или `null`), `done_by` (id сотрудника, который отметил пункт, или `null`). У задачи без
  пунктов и у задач корзины (`with=only_deleted,checklist`) список пуст. Пункты здесь только читаются, отмечают их
  в окне задачи. Правила те же, что в окне задачи: пункты видит тот, кто видит задачу; без права «Видеть примечания,
  задачи и историю» список пуст; без «Видеть телефоны и почты контактов» телефоны и почты в тексте пункта заменены
  словом «скрыто». Ключ API пока читает всю базу, с личными ключами правила пойдут по сотруднику.
  Без `with=checklist` ответ прежний.
- `GET /api/v4/today/stage_times?pipeline_id=…&from=…&to=…&responsible_user_id[]=…` — по каждому этапу воронки:
  сколько сделок на нём сейчас, сколько зашло за период, медиана и среднее время на этапе календарно и в рабочие часы,
  куда уходили с этапа (`exits`: `forward`, `back`, `won`, `lost`, `other_pipeline`; `forward_pct`, `lost_pct`),
  пять сделок, которые сидят на этапе дольше всех. С `from`/`to`: `entered_in_period` — заходы на этап в этот период,
  время на этапе, `passed_through` и `exits` — по отрезкам, закончившимся в периоде, как «Время на этапе» в отчёте.

### Отчёты

Те же расчёты, что в разделе «Отчёты». Параметры у всех трёх: `pipeline_id` (одна или `pipeline_id[]=…`; по умолчанию все
неархивные), `from` и `to` (`ГГГГ-ММ-ДД` по Москве или unix-секунды; по умолчанию последние 30 дней),
`responsible_user_id[]`, `abandon_days`.

- `GET /api/v4/today/report` — отчёт целиком: лиды и их число в день, реакция в рабочее и нерабочее время, воронка
  с конверсией из этапа в этап (`funnel`), выигранные и проигранные, цикл сделки, средний чек и выручка, причины отказа,
  брошенные сделки, по менеджерам, выводы для директора (`ceo`). `with=deals` — ещё и каждая сделка периода
  (первое касание, исход, простой, просроченные задачи). Считает по новым лидам периода, как «Только новые лиды»
  на экране; `scope=all` — как «Все сделки»: воронка — сколько сделок пришло на этап за период, `won_pct` — успешные
  из закрытых за период, у итога и менеджеров `worked` (сделок в работе). Инструмент MCP `report` по умолчанию шлёт
  `scope=all`, как экран. Работа — только действия людей: личный ключ сотрудника — его работа, записи без автора
  и служебных учёток («Настройка отчётов») — нет. `outbound: true` — все выбранные воронки исходящие (база, холодные
  сообщения); у итога `first_touches` (первых касаний за период), `base_waiting` (контактов базы без первого
  сообщения), `reaction_all` (медиана по всем лидам; у исходящих корзины в днях), у `reaction_by_pipeline` —
  `outbound` и `all`.
- `GET /api/v4/today/report/compare` — сравнение менеджеров с прошлым периодом, как «Отчёты → Сравнение».
- `GET /api/v4/today/reaction` — скорость реакции: от появления сделки до первого касания (этап «первое касание»
  и дальше, исходящее сообщение или звонок, закрытая задача, заметка). Итог, отдельно для лидов в рабочее и нерабочее
  время и по менеджерам: медиана календарно и в рабочие часы, доля тронутых за 15 минут и за час рабочего времени.
  По каждой сделке — `reaction_seconds`, `reaction_business_seconds`, у нетронутых `waiting_seconds`. Ещё разбор
  входящих заявок (`inbox`) и просроченные задачи по ответственным (`overdue_tasks`). Касание — действие человека,
  как в отчёте. `outbound_pipeline_id` — исходящие воронки: там реакция — время от загрузки в базу до первого
  сообщения, смотрите календарную медиану.

## Как пишется история

Историю этапов (`deal_stage_history`) и полей (`deal_field_history`) пишут триггеры SQLite при любой правке, откуда бы
она ни пришла. «Отменить» убирает и запись о действии, и запись об отмене. Скрипт, который пишет в базу напрямую,
регистрирует SQL-функции `crm_actor()` (кто правит, может быть NULL) и `crm_quiet()` (0 — писать историю полей,
1 — не писать, так делает перенос данных).
