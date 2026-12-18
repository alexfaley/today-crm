# today CRM: обновлятор (docs/UPDATES.md). Все базовые образы закреплены по digest.
# docker и docker compose — из официального образа docker:27-cli, cosign — из официального образа sigstore,
# git — для режима git (UPDATE_MODE=git, compose.git-updates.yaml): обновление клона по тегу выпуска.
FROM docker:27-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c AS docker
FROM ghcr.io/sigstore/cosign/cosign:v3.1.6@sha256:7d08ec40d6f6fd9ced81a498c367ee6d4dd90d73218f58a791f78661bdbef769 AS cosign
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/updater
COPY deploy/updater/updater.mjs ./updater.mjs
# работает от root: ему нужен сокет Docker. Поэтому он отдельно от CRM и не слушает сеть
CMD ["node", "updater.mjs"]
