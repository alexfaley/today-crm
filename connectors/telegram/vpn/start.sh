#!/bin/sh
# Telegram через VPN (по желанию): туннель в сетевом пространстве edge, где работает и мост Telegram (control).
# В туннель идут только адреса Telegram, остальной трафик узла и CRM — напрямую. Подключение и проверка —
# README.md, раздел «Telegram через VPN». Тип туннеля — TELEGRAM_VPN_TYPE:
#   wireguard  — WireGuard ядра, файл конфигурации провайдера (wg-quick);
#   amneziawg  — AmneziaWG (WireGuard с маскировкой), файл конфигурации из клиента Amnezia;
#   openvpn    — OpenVPN, файл .ovpn (ключи и сертификаты внутри файла);
#   device     — любой другой клиент (Xray, sing-box, Outline…) в своём контейнере в той же сети создаёт
#                интерфейс TELEGRAM_VPN_DEVICE, а здесь только маршруты Telegram в него.
# Запрет без туннеля: сначала ставятся маршруты blackhole с большой метрикой. Пока маршрута туннеля нет
# (подключение, переподключение, клиент упал, контейнер остановлен), Telegram недоступен, а не идёт в обход.
set -eu
umask 077

TYPE=${TELEGRAM_VPN_TYPE:-wireguard}
CONF=${TELEGRAM_VPN_CONF:-/etc/telegram-vpn/vpn.conf}
# IPv4 из https://core.telegram.org/resources/cidr.txt; при смене списка — TELEGRAM_VPN_NETWORKS="сеть/маска …"
NETS4=${TELEGRAM_VPN_NETWORKS:-149.154.160.0/20 91.108.4.0/22 91.108.8.0/22 91.108.12.0/22 91.108.16.0/22 91.108.20.0/22 91.108.56.0/22 91.105.192.0/23 185.76.151.0/24}
NETS6="2001:b28:f23d::/48 2001:b28:f23f::/48 2001:67c:4e8::/48 2001:b28:f23c::/48 2a0a:f280::/32"
FENCE=4000
CLIENT=

die() {
  echo "telegram-vpn: $*" >&2
  exit 1
}
# TELEGRAM_VPN_DRY_RUN=1 печатает команды вместо выполнения (тесты)
dry() { [ -n "${TELEGRAM_VPN_DRY_RUN:-}" ]; }
run() {
  if dry; then echo "$*"; else "$@"; fi
}

case "$TYPE" in
  wireguard | amneziawg | openvpn)
    DEV=tg-vpn
    [ -f "$CONF" ] || die "нет файла конфигурации $CONF (файл провайдера VPN, смонтированный в контейнер)"
    ;;
  device)
    DEV=${TELEGRAM_VPN_DEVICE:-}
    echo "$DEV" | grep -Eq '^[A-Za-z0-9_.-]{1,15}$' ||
      die "TELEGRAM_VPN_DEVICE: имя интерфейса, который создаёт клиент VPN (до 15 знаков), например tun0"
    ;;
  *) die "TELEGRAM_VPN_TYPE: wireguard, amneziawg, openvpn или device, а не «$TYPE»" ;;
esac
for net in $NETS4; do
  # только сети Telegram: маска не шире /8, иначе можно увести в туннель весь трафик узла
  echo "$net" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}/([89]|[12][0-9]|3[0-2])$' ||
    die "TELEGRAM_VPN_NETWORKS: «$net» — нужна сеть IPv4 вида 149.154.160.0/20 с маской от /8"
done
# IPv6 — только если он есть в этой сети; иначе адреса Telegram IPv6 и так недоступны
V6=
if ip -6 route show default 2>/dev/null | grep -q .; then V6=1; fi

# Значения поля [Interface] файла WireGuard через запятую: Address может повторяться.
field() {
  awk -v key="$1" '{
    line = $0; sub(/#.*/, "", line); i = index(line, "="); if (!i) next
    k = substr(line, 1, i - 1); gsub(/[ \t\r]/, "", k)
    if (tolower(k) == key) { v = substr(line, i + 1); gsub(/[ \t\r]/, "", v); out = out (out ? "," : "") v }
  } END { print out }' "$CONF"
}
# Для wg/awg setconf остаются ключи, пиры и параметры маскировки AmneziaWG (Jc, S1, H1…). Поля wg-quick
# (Address, DNS, MTU, Table, PostUp…) отброшены: адрес и MTU ставим сами, свой DNS и «весь трафик в туннель» не нужны.
wg_strip() {
  awk '{
    line = $0; sub(/#.*/, "", line); i = index(line, "=")
    if (i) {
      k = tolower(substr(line, 1, i - 1)); gsub(/[ \t\r]/, "", k)
      if (k ~ /^(address|dns|mtu|table|preup|postup|predown|postdown|saveconfig)$/) next
    }
    print
  }' "$CONF"
}
# Из .ovpn убираем то, что меняет маршруты, DNS, запускает команды или задаёт своё устройство:
# устройство, маршруты и права задаёт этот скрипт. Встроенные блоки <ca>…</ca> не трогаем.
ovpn_strip() {
  awk '
    /^[ \t]*<\/[A-Za-z-]+>/ { inline = 0; print; next }
    /^[ \t]*<[A-Za-z-]+>/ { inline = 1; print; next }
    inline { print; next }
    {
      word = $1; sub(/^--/, "", word); word = tolower(word)
      if (word ~ /^(dev|dev-type|dev-node|user|group|chroot|daemon|up|down|route-up|route-pre-down|ipchange|tls-verify|auth-user-pass-verify|client-connect|client-disconnect|learn-address|script-security|redirect-gateway|redirect-private|route|route-ipv6|route-gateway|dhcp-option|block-outside-dns|register-dns|management|log|log-append|status|writepid|setenv|plugin)$/) next
      print
    }' "$CONF"
}
# Адрес в туннеле и MTU для WireGuard и AmneziaWG
wg_address() {
  addresses=$(field address)
  [ -n "$addresses" ] || die "в $CONF нет Address: адрес в туннеле выдаёт провайдер VPN"
  mtu=$(field mtu)
  for address in $(echo "$addresses" | tr ',' ' '); do
    case "$address" in
      *:*) [ -z "$V6" ] || run ip -6 address add "$address" dev "$DEV" ;;
      *) run ip -4 address add "$address" dev "$DEV" ;;
    esac
  done
  run ip link set "$DEV" mtu "${mtu:-1420}" up
}
setconf() {
  if dry; then
    echo "$1 setconf $DEV <<"
    wg_strip
  else
    wg_strip >/tmp/wg.conf
    "$1" setconf "$DEV" /tmp/wg.conf
    rm -f /tmp/wg.conf
  fi
}
# Маршруты Telegram в туннель (метрика 0 перекрывает запрет). Пропавший интерфейс уносит их с собой, остаётся запрет.
routes() {
  if dry || ip link show dev "$DEV" up 2>/dev/null | grep -q .; then
    for net in $NETS4; do run ip -4 route replace "$net" dev "$DEV" metric 0 2>/dev/null || true; done
    if [ -n "$V6" ]; then
      for net in $NETS6; do run ip -6 route replace "$net" dev "$DEV" metric 0 2>/dev/null || true; done
    fi
  fi
}

# 1. Запрет: без туннеля Telegram недоступен
for net in $NETS4; do run ip -4 route replace blackhole "$net" metric "$FENCE"; done
if [ -n "$V6" ]; then
  for net in $NETS6; do run ip -6 route replace blackhole "$net" metric "$FENCE"; done
fi

# 2. Клиент туннеля
case "$TYPE" in
  wireguard)
    run ip link del "$DEV" 2>/dev/null || true
    run ip link add "$DEV" type wireguard
    setconf wg
    wg_address
    ;;
  amneziawg)
    run ip link del "$DEV" 2>/dev/null || true
    # AmneziaWG в пространстве пользователя: модуль ядра не нужен, нужен /dev/net/tun
    if dry; then echo "amneziawg-go -f $DEV"; else
      amneziawg-go -f "$DEV" &
      CLIENT=$!
      i=0
      until [ -S "/var/run/amneziawg/$DEV.sock" ]; do
        i=$((i + 1))
        [ "$i" -le 50 ] || die "amneziawg-go не создал $DEV: нужен доступ к /dev/net/tun"
        sleep 0.2
      done
    fi
    setconf awg
    wg_address
    ;;
  openvpn)
    if dry; then
      echo "openvpn --config <<"
      ovpn_strip
    else
      ovpn_strip >/tmp/client.ovpn
    fi
    set -- --config /tmp/client.ovpn --dev "$DEV" --dev-type tun --route-noexec --script-security 1 \
      --persist-tun --persist-key --pull-filter ignore redirect-gateway --pull-filter ignore dhcp-option \
      --pull-filter ignore block-outside-dns --verb 3
    if dry; then echo "openvpn $*"; else
      openvpn "$@" &
      CLIENT=$!
    fi
    ;;
  device) ;;
esac
routes
echo "telegram-vpn: $TYPE, Telegram идёт через $DEV ($NETS4)"

dry && exit 0
# запрет на месте: control можно запускать
touch /tmp/ready
trap '[ -z "$CLIENT" ] || kill "$CLIENT" 2>/dev/null; exit 0' TERM INT
while :; do
  sleep 5 &
  wait $! || true
  if [ -n "$CLIENT" ] && ! kill -0 "$CLIENT" 2>/dev/null; then die "клиент $TYPE остановился, контейнер перезапустится"; fi
  routes
done
