# Telegram через VPN (compose.telegram-vpn.yaml, README.md «Telegram через VPN»). Базовые образы закреплены по digest,
# исходники AmneziaWG — по тегу и коммиту: сборка проверяет, что тег указывает на этот коммит.
FROM golang:1.25-alpine3.22@sha256:65b4400aee0927412e9ed791a11893273a49d55df24841f7599660fb80dae464 AS amneziawg
ARG AWG_GO_TAG=v3.1.20261116
ARG AWG_GO_COMMIT=08fe3d33bbb116be09a6183d02609311b8b0c9e8
ARG AWG_TOOLS_TAG=v3.1.20260812
ARG AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843
RUN apk add --no-cache git build-base linux-headers
RUN git clone -q --depth 1 --branch "$AWG_GO_TAG" https://github.com/amnezia-vpn/amneziawg-go /src/go \
 && test "$(git -C /src/go rev-parse HEAD)" = "$AWG_GO_COMMIT" \
 && cd /src/go && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/amneziawg-go .
RUN git clone -q --depth 1 --branch "$AWG_TOOLS_TAG" https://github.com/amnezia-vpn/amneziawg-tools /src/tools \
 && test "$(git -C /src/tools rev-parse HEAD)" = "$AWG_TOOLS_COMMIT" \
 && make -s -C /src/tools/src && install -D -m 0755 /src/tools/src/wg /out/awg

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache iproute2 wireguard-tools-wg openvpn
COPY --from=amneziawg /out/ /usr/local/bin/
COPY --chmod=0755 start.sh /usr/local/bin/telegram-vpn
ENTRYPOINT ["/usr/local/bin/telegram-vpn"]
