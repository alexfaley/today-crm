# Telegram в своей установке

Переписка Telegram попадает в «Диалоги» CRM: рабочие аккаунты сотрудников (личные чаты и выбранные группы) и боты.
Ответ уходит из CRM в тот же чат Telegram. Подключает их коннектор Telegram — отдельная программа рядом с CRM в том
же образе Docker. Память CRM он не тратит, сессии Telegram и ключ к ним хранит в своём томе, отдельно от базы CRM.
Наружу коннектор ничего не открывает: страницу подключения браузер получает через CRM (`/telegram/`), события CRM
идут коннектору по внутренней сети Docker.

## Включение

1. Для рабочих аккаунтов нужно своё приложение Telegram: войдите на [my.telegram.org](https://my.telegram.org),
   откройте «API development tools», создайте приложение и запишите **API ID** и **API Hash**. Для ботов
   приложение не нужно.
2. В `.env` рядом с `compose.yaml` добавьте строки (если `COMPOSE_FILE` уже есть, допишите файл через двоеточие):

   ```sh
   COMPOSE_FILE=compose.yaml:compose.telegram.yaml
   TELEGRAM_API_ID=1234567
   TELEGRAM_API_HASH=<API Hash с my.telegram.org>
   ```

3. Выполните `docker compose up -d --build`. Появится контейнер `telegram`; в журнале
   (`docker compose logs telegram`) — строка «Коннектор Telegram: CRM http://today-crm:3001…».
4. Войдите в CRM владельцем и откройте «Настройки → Данные → Telegram» (или «Настроить Telegram» в «Диалогах»).

## Подключение

- **Рабочий аккаунт.** Введите номер в международном формате: Telegram пришлёт код в приложение, где аккаунт уже
  открыт; при двухэтапной проверке страница спросит облачный пароль. Без номера страница показывает QR-код: его
  сканируют в Telegram на телефоне («Настройки → Устройства → Подключить устройство»). Аккаунтов — до десяти.
  Сохранённая сессия даёт полный доступ к аккаунту, поэтому подключайте рабочие номера.
- **Бот.** Создайте бота у [@BotFather](https://t.me/BotFather) и вставьте его токен. Вебхук у бота должен быть
  выключен, другие программы не должны забирать его сообщения.
- У каждого аккаунта и бота свой канал CRM: сотрудник выбирает, с какого писать, а ответ уходит с того, которому
  написал клиент. Каналы, «Избранное» и служебные сообщения Telegram не передаются; вместо вложений приходит пометка,
  например «[Фото]».
- Отключение — кнопкой у аккаунта на той же странице. Для рабочего аккаунта проверьте, что сессия завершилась:
  Telegram → «Настройки» → «Устройства». Переписка, уже записанная в CRM, остаётся.

## Копии и перенос

Сессии и токены лежат в томе `<проект>_today-crm-telegram` (база `telegram.db` и ключ `telegram.key`). Ключ
создаётся при первом запуске; без него сохранённые подключения не прочитать, а новая установка поверх тома
с другим ключом потеряет доступ к ним. Копируйте том вместе с копиями CRM, например:

```sh
docker run --rm -v today-crm_today-crm-telegram:/from:ro -v "$PWD":/to alpine \
  tar -C /from -czf /to/telegram-$(date +%F).tgz .
```

Копию храните так же бережно, как пароли: в ней всё, что нужно для входа в подключённые аккаунты.

## Обновление

Коннектор работает на том же образе, что и CRM. При сборке из исходников (`docker compose up -d --build`) и при
обновлении из настроек ([UPDATES.md](../UPDATES.md)) он перезапускается вместе с CRM. Подключения после перезапуска
восстанавливаются сами; если нужен повторный вход, страница подключения скажет об этом.

## Telegram через VPN

Если сервер не достаёт до Telegram, коннектор можно пустить через VPN. В туннель идут только
[адреса Telegram](https://core.telegram.org/resources/cidr.txt), остальной трафик сервера и CRM — напрямую. Пока
туннеля нет, Telegram закрыт, а не идёт в обход: сеть коннектора принадлежит контейнеру туннеля, и запрет ставится
раньше, чем коннектор запустится. Из файла провайдера не исполняются команды и не применяются его маршруты и DNS.

| `TELEGRAM_VPN_TYPE` | Что нужно от провайдера |
| --- | --- |
| `wireguard` (по умолчанию) | конфигурация WireGuard (`[Interface]`, `[Peer]`); нужен модуль ядра Linux 5.6+ |
| `amneziawg` | конфигурация AmneziaWG из клиента Amnezia (с `Jc`, `S1`, `H1`…) |
| `openvpn` | файл `.ovpn` с ключами и сертификатами внутри (`<ca>`, `<cert>`, `<key>`) |
| `device` | любой другой клиент в своём контейнере (VLESS, Shadowsocks, Trojan — через sing-box ниже) |

1. Положите файл провайдера рядом с `compose.yaml`: каталог `telegram-vpn` 0700, файл 0600, владелец root.

   ```sh
   sudo install -d -o root -g root -m 0700 telegram-vpn
   sudo install -o root -g root -m 0600 provider.conf telegram-vpn/vpn.conf
   ```

2. В `.env`:

   ```sh
   COMPOSE_FILE=compose.yaml:compose.telegram.yaml:compose.telegram-vpn.yaml
   TELEGRAM_VPN_TYPE=amneziawg
   ```

3. `docker compose up -d --build`, затем проверьте маршрут: ответ должен содержать `dev tg-vpn`.

   ```sh
   docker compose exec telegram-vpn ip route get 149.154.167.50
   ```

Для VLESS с Reality и других протоколов sing-box возьмите образец `connectors/telegram/vpn/sing-box.example.json`,
впишите в `outbounds` свой сервер, сохраните как `telegram-vpn/sing-box.json` (root, 0600) и добавьте в
`COMPOSE_FILE` ещё `compose.telegram-vpn-sing-box.yaml`. Маршрут тогда показывает `dev tg-ext`.

Список адресов Telegram зашит в `connectors/telegram/vpn/start.sh`; если Telegram их сменит, задайте свежий в `.env`:
`TELEGRAM_VPN_NETWORKS="149.154.160.0/20 91.108.4.0/22 …"`. Имя `api.telegram.org` разрешается обычным DNS сервера.

## Выключение

Отключите аккаунты и ботов на странице подключения, затем уберите `compose.telegram.yaml` (и файлы VPN) из
`COMPOSE_FILE` и выполните `docker compose up -d --remove-orphans`. Том с сессиями остаётся, пока его не удалить
(`docker volume rm <проект>_today-crm-telegram`).

## Без Docker

Коннектор — `node connectors/telegram/serve.mjs` из папки CRM после `npm ci --prefix connectors/telegram --omit=dev`.
Ему нужны адреса: `TELEGRAM_CRM_URL=http://127.0.0.1:3001`, `TELEGRAM_HOOK_URL=http://127.0.0.1:3088` и папка
`TELEGRAM_DATA_DIR` для базы и ключа. CRM — `TODAY_CRM_TELEGRAM_PORTAL=1`,
`TODAY_CRM_TELEGRAM_URL=http://127.0.0.1:3087`, `TODAY_CRM_TELEGRAM_HOOKS=http://127.0.0.1:3088` и
`TODAY_CRM_WEBHOOK_ALLOWED_HOSTS=127.0.0.1`. Порты 3087 и 3088 наружу не открывайте.
