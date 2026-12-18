#!/usr/bin/env bash
# Ночная копия today CRM: cron на хосте в 03:50, до ночного restic в 04:00.
# Копия собирается в томе today-crm_backups как .tmp-…, после проверки переименовывается в today-crm-…; хранятся 7 последних.
# Журнал: /var/log/today-crm-backup.log
set -euo pipefail
exec >>/var/log/today-crm-backup.log 2>&1
echo "$(date -Is) старт"
if docker exec today-crm node scripts/backup.mjs create /app/backups; then
  echo "$(date -Is) копия готова"
else
  echo "$(date -Is) ОШИБКА копии"
  exit 1
fi
