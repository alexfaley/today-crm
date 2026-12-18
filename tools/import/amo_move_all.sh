#!/usr/bin/env bash
# Полный переезд из amoCRM: несколько воронок по очереди в одну базу today CRM, со сверкой после каждой.
#
#   tools/import/amo_move_all.sh <база.db> <папка вложений> <папка карт> <id воронки> [<id воронки> ...]
#
# Перед запуском каждая воронка выгружена tools/import/amo_export.py в data/src-<id>-<дата>/ (дата — EXPORT_DATE,
# по умолчанию сегодня). Каждая следующая загрузка получает карты уже загруженных воронок (--reuse): общие контакты,
# компании, примечания и задачи второй раз не создаются. map.json воронки уходит в <папку карт>/<id>.json.
# Остановка на первой ошибке или расхождении сверки.
#
# Настройки через переменные окружения:
#   USERS=users.json        сотрудники (см. amo_load.py --users)
#   OWNER=email             ответственный во всех сделках и задачах (amo_load.py --owner)
#   ARCHIVE="id id"         эти воронки сразу в архив и без вложений
#   FILES=open|all|none     вложения: только открытых сделок (по умолчанию), все, никаких
#   EXPORT_DATE=ГГГГ-ММ-ДД  дата выгрузок в имени папки
set -euo pipefail
[ $# -ge 4 ] || { sed -n 2,16p "$0"; exit 1; }
DB=$1; UPLOADS=$2; MAPS=$3; shift 3
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
DATE=${EXPORT_DATE:-$(date +%F)}
mkdir -p "$MAPS"
reuse=()
users=()
owner=()
[ -n "${USERS:-}" ] && users=(--users "$USERS")
[ -n "${OWNER:-}" ] && owner=(--owner "$OWNER")
for id in "$@"; do
  exp=$ROOT/data/src-$id-$DATE
  [ -f "$exp/pipeline.json" ] || { echo "Нет выгрузки $exp — сначала tools/import/amo_export.py $id" >&2; exit 1; }
  extra=()
  case " ${ARCHIVE:-} " in
    *" $id "*) extra+=(--archive --no-files) ;;
    *) case ${FILES:-open} in none) extra+=(--no-files) ;; open) extra+=(--open-files-only) ;; esac ;;
  esac
  echo "=== $id $(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['name'])" "$exp/pipeline.json") ${extra[*]}"
  rm -f "$exp/map.json"
  python3 -I "$HERE/amo_load.py" "$exp" "$DB" "$UPLOADS" ${users[@]+"${users[@]}"} ${owner[@]+"${owner[@]}"} ${reuse[@]+"${reuse[@]}"} ${extra[@]+"${extra[@]}"}
  python3 -I "$HERE/amo_verify.py" "$exp" "$DB" 20 ${reuse[@]+"${reuse[@]}"} ${owner[@]+"${owner[@]}"} ${extra[@]+"${extra[@]}"} | grep -E "НЕ СХОДИТСЯ|ИТОГ"
  mv "$exp/map.json" "$MAPS/$id.json"
  reuse+=(--reuse "$MAPS/$id.json")
done
echo "=== загружено и сверено воронок: $#"
