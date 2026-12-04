ARG CLOUD_BASE=python:3.13-slim
FROM node:22-slim AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
ARG OMP_BUILD_COMMIT=source
RUN npm run build

FROM ${CLOUD_BASE} AS http_inspection
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=1 -o Acquire::https::Timeout=15 update \
    && apt-get -o Acquire::Retries=1 -o Acquire::https::Timeout=15 install -y --no-install-recommends gcc libc6-dev cmake make \
    && rm -rf /var/lib/apt/lists/*
COPY third_party/libinjection /src
RUN cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release \
    && cmake --build /build --parallel 2 \
    && cmake --install /build --prefix /out

FROM ${CLOUD_BASE} AS cloud-release
ARG OMP_BUILD_COMMIT
WORKDIR /app
COPY wheels/ /tmp/cloud-wheels/
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --no-index --find-links=/tmp/cloud-wheels -r requirements.txt \
    && pip check && rm -rf /tmp/cloud-wheels /app/server /app/web/dist
COPY --from=http_inspection /out/libomp_injection.so /usr/local/lib/libomp_injection.so
COPY --from=http_inspection /out/libinjection-LICENSE.txt /usr/local/share/licenses/libinjection/COPYING
COPY server/ /app/server/
COPY web/dist/ /app/web/dist/
LABEL org.opencontainers.image.revision=$OMP_BUILD_COMMIT

FROM python:3.13-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libglib2.0-0 poppler-utils && rm -rf /var/lib/apt/lists/*
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server/ ./server/
COPY --from=web /build/web/dist/ ./web/dist/
COPY --from=http_inspection /out/libomp_injection.so /usr/local/lib/libomp_injection.so
COPY --from=http_inspection /out/libinjection-LICENSE.txt /usr/local/share/licenses/libinjection/COPYING
ENV OMP_DATA=/data PYTHONUNBUFFERED=1 OMP_NUM_THREADS=1
EXPOSE 8000
CMD ["uvicorn","server.main:app","--host","0.0.0.0","--port","8000","--no-proxy-headers","--no-access-log","--ws","websockets-sansio","--ws-max-size","2048","--ws-max-queue","4"]
