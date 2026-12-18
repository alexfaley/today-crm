# Базовый образ закреплён по digest (согласовано с проверкой безопасности)
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build

WORKDIR /app
# инструменты сборки нужны только для better-sqlite3, в рабочий образ они не попадают
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
# better-sqlite3 собирается из исходников с заголовками из образа: install-скрипт не качает бинарник с GitHub
ENV npm_config_build_from_source=true npm_config_nodedir=/usr/local
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# коннектор Telegram (connectors/telegram, compose.telegram.yaml): свои зависимости, отдельный процесс рядом с CRM;
# сборочные скрипты пакетов не запускаются, в процесс CRM библиотека Telegram не попадает
COPY connectors/telegram/package.json connectors/telegram/package-lock.json ./connectors/telegram/
RUN npm ci --prefix connectors/telegram --omit=dev --ignore-scripts --no-audit --no-fund
# параметры сборки интерфейса; объявлены после npm ci, чтобы смена пути или демо-признака не сбрасывала слой зависимостей
ARG TODAY_CRM_BASE_PATH=/
ARG VITE_PUBLIC_DEMO=0
ENV TODAY_CRM_BASE_PATH=${TODAY_CRM_BASE_PATH} VITE_PUBLIC_DEMO=${VITE_PUBLIC_DEMO}
COPY vendor ./vendor
COPY server ./server
COPY src ./src
COPY public ./public
COPY index.html embed-reports.html vite.config.js vite.embed.config.js ./
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
# признак образа демо нужен и при запуске: scripts/public-demo.mjs без него не стартует (боевой образ — 0)
ARG VITE_PUBLIC_DEMO=0
WORKDIR /app
ENV VITE_PUBLIC_DEMO=${VITE_PUBLIC_DEMO} \
    NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    UPLOAD_DIR=/app/data/uploads \
    DATABASE_PATH=/app/data/today-crm.db
# распределитель памяти jemalloc (проверено): лучше glibc возвращает системе память,
# освобождённую потоками отчётов и поиска (тестовый сервер, 200 000 сделок: в покое 202 → 134 МБ, скорость та же).
# Пакет из штатного репозитория Debian образа, версия закреплена; путь библиотеки зависит от архитектуры — ссылка
# с постоянным путём, сборка падает, если её нет. Загрузку проверяет deploy/release.sh (/proc/1/maps)
RUN apt-get update && apt-get install -y --no-install-recommends libjemalloc2=5.3.0-1 \
    && ln -s "$(ls /usr/lib/*-linux-gnu/libjemalloc.so.2)" /usr/local/lib/libjemalloc.so.2 \
    && test -e /usr/local/lib/libjemalloc.so.2 \
    && rm -rf /var/lib/apt/lists/*
ENV LD_PRELOAD=/usr/local/lib/libjemalloc.so.2
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/vendor ./vendor
COPY --from=build --chown=node:node /app/node_modules ./node_modules
# коннектор Telegram: тот же образ запускается вторым контейнером (node connectors/telegram/serve.mjs)
COPY --from=build --chown=node:node /app/connectors/telegram/node_modules ./connectors/telegram/node_modules
COPY --chown=node:node connectors/telegram/*.mjs connectors/telegram/package.json ./connectors/telegram/
# модули src/, общие для браузера и сервера (сервер их импортирует): раскладка карточки, маски телефона и почты
COPY --from=build --chown=node:node /app/src/deal-card-layout.js ./src/deal-card-layout.js
COPY --from=build --chown=node:node /app/src/phone-mask.js ./src/phone-mask.js
COPY --from=build --chown=node:node /app/src/task-types.js ./src/task-types.js
# какие свои поля контакта — мессенджеры: политика прав скрывает их от роли без контактных данных
COPY --from=build --chown=node:node /app/src/contact-details.js ./src/contact-details.js
# языки интерфейса: сервер собирает тексты отчётов на языке запроса и делит словари с браузером
COPY --from=build --chown=node:node /app/src/i18n.js ./src/i18n.js
COPY --from=build --chown=node:node /app/src/i18n ./src/i18n
# оба словаря для сервера
COPY --from=build --chown=node:node /app/src/i18n-dicts.js ./src/i18n-dicts.js
# память браузера и разбор JSON — их импортирует i18n.js
COPY --from=build --chown=node:node /app/src/storage.js ./src/storage.js
COPY --from=build --chown=node:node /app/src/json.js ./src/json.js
# тема ответа на письмо: одно правило для сервера и браузера (server/comms/actions.js)
COPY --from=build --chown=node:node /app/src/mail-subject.js ./src/mail-subject.js
# проверка скина: сервер проверяет свой скин сотрудника теми же правилами, что и браузер (server/skin-bundle.js)
COPY --from=build --chown=node:node /app/src/skins/skin-check.js ./src/skins/skin-check.js
# служебные скрипты (копии, обновлятор вызывает scripts/backup.mjs внутри контейнера)
COPY --chown=node:node scripts ./scripts
# демо-записи звонков и фото переписки (deploy/demo/…, меньше 1 МБ): server/comms/recording.js отдаёт их только в образе демо
COPY --chown=node:node deploy/demo ./deploy/demo
# скрипт MCP для скачивания из CRM (GET /mcp/today-crm.py, личные ключи)
COPY --chown=node:node mcp/today_crm_mcp.py mcp/opencrm_mcp.py ./mcp/
# /app/updater — общая папка с обновлятором (docs/UPDATES.md): том берёт хозяина отсюда, CRM кладёт туда заявку
# /app/telegram-data — том коннектора Telegram: его база и ключ, отдельно от данных CRM
RUN mkdir -p /app/data /app/backups /app/updater /app/telegram-data \
    && chown node:node /app/data /app/backups /app/updater /app/telegram-data \
    && chmod 0700 /app/telegram-data
# коммит выпуска — в «Настройки → Обновления» рядом с номером версии
ARG TODAY_CRM_COMMIT=
ENV TODAY_CRM_COMMIT=${TODAY_CRM_COMMIT}
# распределитель памяти glibc — на случай отката с jemalloc (выше): две арены и крупные куски (от 128 КБ)
# отдельными страницами, которые сразу возвращаются системе (замер в покое 294 → 206 МБ)
ENV MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072
USER node
EXPOSE 3001
HEALTHCHECK --start-period=10s --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3001/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
