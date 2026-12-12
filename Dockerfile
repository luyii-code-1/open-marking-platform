ARG CLOUD_BASE=python:3.13-slim
FROM node:22-slim AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
ARG OMP_BUILD_COMMIT=source
RUN npm run build

# A clean environment keeps packages inherited from previous releases out of
# the resolver. The wheel layer stays in the builder, outside the runtime.
FROM ${CLOUD_BASE} AS cloud-python
WORKDIR /app
RUN /usr/local/bin/python -c "import sys, platform; assert sys.version_info[:2] == (3, 13) and platform.machine() == 'x86_64', 'Expected CPython 3.13 on Linux x86_64'"
COPY wheels/ /tmp/cloud-wheels/
COPY requirements.txt deploy/cloud-wheels.txt /app/
RUN /usr/local/bin/python -m venv --clear /opt/omp-python \
    && /opt/omp-python/bin/python -m pip install --no-cache-dir --no-index --only-binary=:all: \
       --find-links=/tmp/cloud-wheels --require-hashes -r cloud-wheels.txt \
    && /opt/omp-python/bin/python -m pip install --dry-run --no-index -r requirements.txt \
    && /opt/omp-python/bin/python -m pip check \
    && /opt/omp-python/bin/python -m pip freeze --all > /app/cloud-installed.txt

FROM ${CLOUD_BASE} AS cloud-release
WORKDIR /app
RUN rm -rf /opt/omp-python
COPY --from=cloud-python /opt/omp-python /opt/omp-python
COPY --from=cloud-python /app/requirements.txt /app/cloud-wheels.txt /app/cloud-installed.txt /app/
ENV PATH="/opt/omp-python/bin:${PATH}" PYTHONNOUSERSITE=1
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
COPY requirements.txt deploy/cloud-wheels.txt ./
RUN if [ "$(uname -m)" = x86_64 ]; then \
        pip install --no-cache-dir --only-binary=:all: --require-hashes -r cloud-wheels.txt \
        && pip install --dry-run --no-index -r requirements.txt; \
    else pip install --no-cache-dir -r requirements.txt; fi \
    && pip check && pip freeze --all > /app/cloud-installed.txt
COPY server/ ./server/
COPY scan_core/ ./scan_core/
COPY --from=web /build/web/dist/ ./web/dist/
ENV OMP_DATA=/data PYTHONUNBUFFERED=1 OMP_NUM_THREADS=1
EXPOSE 8000
CMD ["uvicorn","server.main:app","--host","0.0.0.0","--port","8000","--no-proxy-headers","--no-access-log","--ws","websockets-sansio","--ws-max-size","2048","--ws-max-queue","4"]
