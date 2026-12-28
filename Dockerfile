ARG NODE_IMAGE=node:24.13.0-bookworm-slim@sha256:4660b1ca8b28d6d1906fd644abe34b2ed81d15434d26d845ef0aced307cf4b6f

FROM ${NODE_IMAGE} AS node-base
ENV PNPM_HOME=/pnpm
RUN corepack enable && corepack prepare pnpm@12.16.1 --activate
WORKDIR /app

FROM node-base AS package-manager
COPY package.json ./
RUN pnpm --version

FROM package-manager AS dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile

FROM dependencies AS build
COPY tsconfig.json tsconfig.web.json vite.config.mts biome.json ./
COPY src ./src
COPY web ./web
RUN pnpm build

FROM package-manager AS production-dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile --prod

FROM node-base AS clipyyy
ARG CLIPYYY_REPOSITORY=https://github.com/T3-Venture-Labs-Limited/clipyyy.git
ARG CLIPYYY_REVISION=fb45e2b0efc300e8f5a090618dc4f4a3c61016e2
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uv /usr/local/bin/uv
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uvx /usr/local/bin/uvx
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      python3 \
      python3-venv \
    && rm -rf /var/lib/apt/lists/*
RUN git init /opt/clipyyy \
    && git -C /opt/clipyyy remote add origin "${CLIPYYY_REPOSITORY}" \
    && git -C /opt/clipyyy fetch --depth 1 origin "${CLIPYYY_REVISION}" \
    && git -C /opt/clipyyy checkout --detach FETCH_HEAD \
    && test "$(git -C /opt/clipyyy rev-parse HEAD)" = "${CLIPYYY_REVISION}" \
    && grep -Fx 'MIT License' /opt/clipyyy/LICENSE >/dev/null \
    && cd /opt/clipyyy \
    && uv sync --frozen --no-dev \
    && test "$(/opt/clipyyy/.venv/bin/clipyyy --version)" = "clipyyy 0.1.0" \
    && rm -rf /opt/clipyyy/.git

FROM node-base AS runtime
ENV NODE_ENV=production \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1 \
    CLIPFLOW_API_HOST=0.0.0.0 \
    CLIPFLOW_ARTIFACT_DIR=/data/artifacts \
    CLIPFLOW_STAGING_DIR=/data/staging \
    CLIPFLOW_UPLOAD_DIR=/data/uploads \
    CLIPFLOW_JOB_DIR=/data/jobs \
    CLIPFLOW_MODEL_CACHE_DIR=/data/models \
    CLIPFLOW_WHISPER_MODEL_DIR=/data/models/whisper-small \
    CLIPFLOW_PREVIEW_DIR=/data/previews \
    CLIPFLOW_WORKER_READY_FILE=/run/clipflow/worker.ready
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      ffmpeg \
      fontconfig \
      fonts-dejavu-core \
      fonts-lato \
      libgl1 \
      libglib2.0-0 \
      libgomp1 \
      python3 \
    && rm -rf /var/lib/apt/lists/*
RUN apt-get update \
    && apt-get install -y --no-install-recommends libegl1 libgles2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=clipyyy /opt/clipyyy /opt/clipyyy
COPY --from=production-dependencies /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY --from=build /app/dist-web /app/dist-web
COPY migrations /app/migrations
COPY deploy/clipyyy/transcribe.py deploy/clipyyy/prepare-model.py /app/deploy/clipyyy/
RUN ln -s /opt/clipyyy/.venv/bin/clipyyy /usr/local/bin/clipyyy \
    && chmod -R a+rX /opt/clipyyy \
    && mkdir -p /data /run/clipflow \
    && chown -R node:node /app /data /run/clipflow
ENV CLIPFLOW_WEB_ROOT=/app/dist-web
USER node
ARG CLIPFLOW_REVISION=unknown
ARG CLIPYYY_REVISION=fb45e2b0efc300e8f5a090618dc4f4a3c61016e2
LABEL org.opencontainers.image.revision="${CLIPFLOW_REVISION}" \
      org.opencontainers.image.title="ClipFlow" \
      org.opencontainers.image.description="ClipFlow API and worker runtime" \
      io.clipflow.clipyyy.revision="${CLIPYYY_REVISION}"
EXPOSE 3000
CMD ["node", "dist/main.js"]
