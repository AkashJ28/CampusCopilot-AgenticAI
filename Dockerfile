FROM node:20-bookworm-slim AS node_base

FROM python:3.11-slim-bookworm

# Bring Node.js 20 runtime and npm (removed after install) into the Python image
COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r app \
    && useradd -r -g app -d /app -s /usr/sbin/nologin app \
    && mkdir -p /app \
    && chown app:app /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    ENABLE_LOCAL_LLM=false \
    ALLOW_PUBLIC_REGISTER=false

WORKDIR /app

# Install AI Agent dependencies
COPY ai-agent/requirements.txt /app/ai-agent/requirements.txt
RUN pip install --no-cache-dir -r /app/ai-agent/requirements.txt

# Install Backend production dependencies, then remove npm from runtime image
COPY --chown=app:app backend/package.json backend/package-lock.json /app/backend/
RUN cd /app/backend \
    && npm ci --omit=dev \
    && npm cache clean --force \
    && rm -f /usr/local/bin/npm \
    && rm -rf /usr/local/lib/node_modules/npm

# Copy application code and startup script
COPY --chown=app:app ai-agent /app/ai-agent
COPY --chown=app:app backend /app/backend
COPY --chown=app:app start.sh /app/start.sh
RUN sed -i 's/\r$//' /app/start.sh && chmod 0755 /app/start.sh

USER app

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD python3 -c "import os, sys, urllib.request; r = urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"3001\")}/api/health', timeout=3); r.close(); sys.exit(0 if r.status == 200 else 1)"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/start.sh"]
