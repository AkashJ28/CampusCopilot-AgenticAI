FROM node:20-bookworm-slim AS node_base

FROM python:3.11-slim-bookworm

# Bring Node.js 20 runtime and npm into the Python image
COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    ENABLE_LOCAL_LLM=false \
    ALLOW_PUBLIC_REGISTER=false

WORKDIR /app

# Install AI Agent dependencies
COPY ai-agent/requirements.txt /app/ai-agent/requirements.txt
RUN pip install --no-cache-dir -r /app/ai-agent/requirements.txt

# Install Backend production dependencies
COPY backend/package.json backend/package-lock.json /app/backend/
RUN cd /app/backend && npm ci --omit=dev

# Copy application code and startup script
COPY ai-agent /app/ai-agent
COPY backend /app/backend
COPY start.sh /app/start.sh
RUN sed -i 's/\r$//' /app/start.sh && chmod +x /app/start.sh

EXPOSE 3001

CMD ["/app/start.sh"]
