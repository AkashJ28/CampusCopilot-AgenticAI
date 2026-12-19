#!/usr/bin/env bash
set -euo pipefail

export PORT="${PORT:-3001}"
export AI_AGENT_URL="${AI_AGENT_URL:-http://127.0.0.1:8000}"
export NODE_API_BASE_URL="${NODE_API_BASE_URL:-http://127.0.0.1:${PORT}}"
export ENABLE_LOCAL_LLM="${ENABLE_LOCAL_LLM:-false}"

# Generate a shared internal secret per container boot if not explicitly provided
if [ -z "${INTERNAL_API_SECRET:-}" ]; then
  export INTERNAL_API_SECRET="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

cd /app/ai-agent
uvicorn main:app --host 127.0.0.1 --port 8000 --workers 1 &
AGENT_PID=$!

cd /app/backend
node --max-old-space-size=200 index.js &
BACKEND_PID=$!

cleanup() {
  kill -TERM "$AGENT_PID" "$BACKEND_PID" 2>/dev/null || true
  wait "$AGENT_PID" "$BACKEND_PID" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

# Exit immediately if either service dies so Render restarts the container
wait -n "$AGENT_PID" "$BACKEND_PID"
EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
