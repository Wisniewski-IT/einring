# einring - single image: Fastify BFF serving the API under /api and the web build as static files.
FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/tokens/package.json packages/tokens/
COPY apps/bff/package.json apps/bff/
COPY apps/app/package.json apps/app/
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/tokens packages/tokens
COPY apps/bff apps/bff
COPY apps/app apps/app
# UI component sources live in the biti submodule (vite/tsconfig `@/` alias).
COPY biti biti

# Public OIDC settings are baked into the web bundle at build time (no secrets).
ARG VITE_AUTHENTIK_ISSUER
ARG VITE_AUTHENTIK_CLIENT_ID
ENV VITE_AUTHENTIK_ISSUER=$VITE_AUTHENTIK_ISSUER VITE_AUTHENTIK_CLIENT_ID=$VITE_AUTHENTIK_CLIENT_ID

RUN pnpm --filter @einring/tokens build \
 && pnpm --filter @einring/app build \
 && pnpm --filter @einring/bff build \
 && pnpm --filter @einring/bff deploy --prod --legacy /out/bff

# Runtime base is Debian slim, not alpine (owner decision 2026-12-12, einnote-tts
# spec): piper TTS needs glibc onnxruntime wheels — the alpine edge/testing
# piper-tts package requires python3~3.14, which no stable alpine ships.
FROM node:22-bookworm-slim
# musicdl module: yt-dlp worker needs python3 + ffmpeg on PATH;
# einnote TTS: piper-tts (pinned) — pip installs into the system python, which
# is acceptable in a single-purpose container image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg git ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages yt-dlp piper-tts==1.9.0 \
 && apt-get purge -y python3-pip \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATA_DIR=/data STATIC_DIR=/srv/web
WORKDIR /srv/bff
COPY --from=build /out/bff ./
# wit_pytools submodule: the musicdl worker imports ytdlptools from here
COPY wit_pytools /srv/bff/wit_pytools
COPY --from=build /repo/apps/app/dist /srv/web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
