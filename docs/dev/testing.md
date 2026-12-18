# Тесты и CI

[← Документация](../README.md) · [Разработчикам](README.md)

## Юнит- и серверные тесты

```bash
npm test                              # все, кроме скорости: node --test tests/*.test.js
npm run test:speed                    # тесты скорости: tests/*.speed.js
node --test tests/phone-mask.test.js  # один файл
```

Серверный тест поднимает приложение на временной базе и ходит в него `fetch`. Каркас:

```js
const directory = mkdtempSync(join(tmpdir(), 'my-test-'));
process.env.DATABASE_PATH = join(directory, 'crm.db');
process.env.UPLOAD_DIR = join(directory, 'uploads');
process.env.NODE_ENV = 'test';
const { app, db } = await import('../server/index.js');
const server = app.listen(0, '127.0.0.1');
// … POST /api/setup, запросы, проверки …
server.close();
db.close();
rmSync(directory, { recursive: true, force: true });
```

Каждый файл `node --test` запускает в своём процессе, поэтому у каждого теста своя база. Пример —
`tests/contact-phones.test.js`.

### Переменные окружения в тестах

- `TODAY_CRM_WEBHOOK_WORKER=1` включает доставку вебхуков при `NODE_ENV=test`. Без неё очередь ничего не отправляет,
  немедленная доставка «Позвонить» и «Написать» тоже молчит.
- `TODAY_CRM_WEBHOOK_TICK=0` выключает такт очереди раз в 5 секунд: событие доходит до приёмника только немедленной
  доставкой (`deliverNow`), и тест проверяет именно её (`tests/comms-actions.test.js`). Только для тестов, на боевом
  сервере её не задают.
- `TODAY_CRM_WEBHOOK_ALLOWED_HOSTS` и `TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS` тесты ставят в `127.0.0.1`, чтобы вебхуки
  и запись звонка ходили на приёмник теста на этом же компьютере.

## Сторожа правил

Тесты, которые следят за правилами проекта:

| Тест                              | Что не пропустит                                                          |
| --------------------------------- | ------------------------------------------------------------------------- |
| `tests/design-system.test.js`     | цвет, шрифт, отступ или скругление в CSS без токена                       |
| `tests/dismiss-rule.test.js`      | свой обработчик «щелчка мимо» вместо `useDismiss`                         |
| `tests/list-limits.test.js`       | `LIMIT` без страниц и `.slice(0, N)` на длинных списках                   |
| `tests/dockerfile-src.test.js`    | модуль `src/`, нужный серверу, но не скопированный в рабочий образ        |
| `tests/public-demo-guard.test.js` | запуск публичного демо и гостевого входа вне образа демо                  |
| `tests/query-plans.test.js`       | запрос, который перебирает целиком растущую таблицу (обход всех GET-маршрутов) |
| `tests/bundle-size.test.js`       | JS до первого кадра больше бюджета, словари в главном файле, нет предзагрузки |

Сторожа скорости и их происхождение — [Скорость](performance.md).

Сторож сломался — исправьте код. Исключение добавляется строкой в его список `ALLOWED` с причиной и только
по согласованию.

## Тесты интерфейса (e2e)

```bash
npm run build                                   # e2e идут по собранному dist/
npm run test:e2e                                # Chromium и WebKit
npm run test:e2e -- --project chromium          # один браузер
npx playwright test e2e/contact-phones.spec.js  # один файл
```

Для каждого браузера `scripts/e2e-server.mjs` поднимает свой сервер (порты 3201 и следующие) со свежей демо-базой
и тестовым администратором. Рабочие данные тесты не трогают. Если на 3201 уже что-то запущено, остановите это.

Фикстуры — `e2e/fixtures.js`: `page` уже вошёл, `api` создаёт данные (`api.createDeal`, `api.post`, `api.deal`),
`uniqueName()` даёт уникальное имя. Элементы ищите по роли и подписи (`getByRole('button', { name: … })`): так тест
проверяет и доступность.

Изменили интерфейс — сначала `npm run build`, иначе e2e проверят старую сборку.

## CI

`.github/workflows/ci.yml` на каждый push в `main` и pull request:

1. `npm ci`, `npm run format:check`, `npm run lint`, `npm test`, `npm run build` и образ;
2. каждый десятый прогон (номер прогона делится на 10) и ручной запуск (workflow_dispatch): ещё `npm run test:speed` и e2e в Chromium и WebKit; при падении — отчёт Playwright и снимки в артефактах на 7 дней;
3. коммит, где с последнего зелёного прогона менялись только `docs/` и `*.md`, проходит без тестов и образа (прогон есть и зелёный, сторож выкладки его видит).

Перед выпуском прогоните `npm run test:speed` и e2e в обоих браузерах: CI запускает их только в каждом десятом прогоне
и по кнопке.

Тесты скорости (`*.speed.js`) проверяют время ответов и очереди тяжёлых запросов и падают от нагрузки на машину, поэтому они отдельно. Новый тест, который сравнивает время или гоняет большую базу, называйте `<имя>.speed.js`.

Если шаг `playwright install` висит дольше 3 минут, отмените прогон и запустите заново.
