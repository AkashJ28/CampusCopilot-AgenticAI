#!/usr/bin/env bash
set -euo pipefail

export PORT="${PORT:-3001}"
export AI_AGENT_PORT="${AI_AGENT_PORT:-8000}"
export AI_AGENT_URL="${AI_AGENT_URL:-http://127.0.0.1:${AI_AGENT_PORT}}"
export NODE_API_BASE_URL="${NODE_API_BASE_URL:-http://127.0.0.1:${PORT}}"
export ENABLE_LOCAL_LLM="${ENABLE_LOCAL_LLM:-false}"

# Generate a shared internal secret per container boot if not explicitly provided
if [ -z "${INTERNAL_API_SECRET:-}" ]; then
  echo "WARN: INTERNAL_API_SECRET is unset; generating ephemeral per-boot secret (single-container only). Set INTERNAL_API_SECRET explicitly for multi-replica deployments." >&2
  export INTERNAL_API_SECRET="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

AGENT_PID=""
BACKEND_PID=""
CLEANING_UP=0

cleanup() {
  local sig_exit="${1:-}"
  if [ "$CLEANING_UP" -eq 1 ]; then
    return 0
  fi
  CLEANING_UP=1
  trap - SIGTERM SIGINT

  local pids=()
  [ -n "$AGENT_PID" ] && pids+=("$AGENT_PID")
  [ -n "$BACKEND_PID" ] && pids+=("$BACKEND_PID")

  if [ "${#pids[@]}" -gt 0 ]; then
    for pid in "${pids[@]}"; do
      kill -TERM "$pid" 2>/dev/null || true
    done

    # Allow up to 10s for graceful shutdown before falling back to SIGKILL
    local alive=1
    for _ in $(seq 1 20); do
      alive=0
      for pid in "${pids[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
          alive=1
          break
        fi
      done
      if [ "$alive" -eq 0 ]; then
        break
      fi
      sleep 0.5
    done

    if [ "$alive" -eq 1 ]; then
      for pid in "${pids[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
          kill -KILL "$pid" 2>/dev/null || true
        fi
      done
    fi

    for pid in "${pids[@]}"; do
      wait "$pid" 2>/dev/null || true
    done
  fi

  if [ -n "$sig_exit" ]; then
    exit "$sig_exit"
  fi
}

trap 'cleanup 143' SIGTERM
trap 'cleanup 130' SIGINT

cd /app/ai-agent
uvicorn main:app --host 127.0.0.1 --port "$AI_AGENT_PORT" --workers 1 &
AGENT_PID=$!

# Wait up to 30s for FastAPI /health before starting Node.js
READY=0
for _ in $(seq 1 30); do
  if ! kill -0 "$AGENT_PID" 2>/dev/null; then
    echo "FastAPI process exited before becoming ready." >&2
    EXIT_CODE=1
    wait "$AGENT_PID" 2>/dev/null || EXIT_CODE=$?
    cleanup
    exit "$EXIT_CODE"
  fi
  if CHECK_URL="http://127.0.0.1:${AI_AGENT_PORT}/health" python3 -c 'import os, sys, urllib.request; r = urllib.request.urlopen(os.environ["CHECK_URL"], timeout=2); sys.exit(0 if r.status == 200 else 1)' 2>/dev/null; then
    READY=1
    break
  fi
  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo "FastAPI failed to become ready within 30s." >&2
  cleanup
  exit 1
fi

cd /app/backend
node --max-old-space-size=200 index.js &
BACKEND_PID=$!

# Exit cleanly if either service dies so Render restarts the container
EXIT_CODE=0
wait -n "$AGENT_PID" "$BACKEND_PID" || EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
