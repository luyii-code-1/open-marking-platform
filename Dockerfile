ARG CLOUD_BASE=python:3.13-slim
FROM node:22-slim AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
ARG OMP_BUILD_COMMIT=source
RUN npm run build

FROM ${CLOUD_BASE} AS cloud-release
WORKDIR /app
COPY wheels/ /tmp/cloud-wheels/
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --no-index --find-links=/tmp/cloud-wheels -r requirements.txt \
    && pip check && rm -rf /tmp/cloud-wheels
COPY server/fonts/ /app/server/fonts/
RUN find /app/server -maxdepth 1 -mindepth 1 ! -name fonts -exec rm -rf {} + \
    && rm -rf /app/web/dist
COPY server-code/ /app/server/
COPY scan_core/ /app/scan_core/
COPY web/dist/ /app/web/dist/
ARG OMP_BUILD_COMMIT
LABEL org.opencontainers.image.revision=$OMP_BUILD_COMMIT

FROM python:3.13-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libglib2.0-0 poppler-utils && rm -rf /var/lib/apt/lists/*
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server/ ./server/
COPY scan_core/ ./scan_core/
COPY --from=web /build/web/dist/ ./web/dist/
ENV OMP_DATA=/data PYTHONUNBUFFERED=1 OMP_NUM_THREADS=1
EXPOSE 8000
CMD ["uvicorn","server.main:app","--host","0.0.0.0","--port","8000","--no-proxy-headers","--no-access-log","--ws","websockets-sansio","--ws-max-size","2048","--ws-max-queue","4"]
