const { recordTelemetryEvent } = require("../services/metrics");

const SERVICE_NAME = "campus-copilot-backend";
const MAX_DEPTH = 4;
const MAX_STRING_LENGTH = 1000;
const MAX_ARRAY_LENGTH = 50;
const MAX_OBJECT_KEYS = 50;

const REDACTED_KEYS = new Set([
  "password",
  "password_hash",
  "oldpassword",
  "newpassword",
  "confirmnewpassword",
  "token",
  "jwt_secret",
  "database_url",
  "azure_openai_api_key",
  "remediation_webhook_secret",
  "health_ready_secret",
  "internal_api_secret",
  "authorization",
  "cookie",
  "apikey",
  "api_key",
  "connectionstring",
  "rawprompt",
  "telegram_bot_token",
  "telegram_webhook_secret",
  "alert_webhook_url",
  "remediation_webhook_url",
  "secret",
  "access_token",
  "refresh_token",
  "x-telegram-bot-api-secret-token",
  "x-health-secret",
  "x-internal-key",
  "set-cookie",
]);

const TELEGRAM_BOT_TOKEN_RE = /bot\d+:[A-Za-z0-9_-]{20,}/g;
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi;
const POSTGRES_URL_PASSWORD_RE = /(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi;

function redactAndTruncateString(str) {
  let out = str
    .replace(TELEGRAM_BOT_TOKEN_RE, "bot[REDACTED]")
    .replace(BEARER_TOKEN_RE, "Bearer [REDACTED]")
    .replace(POSTGRES_URL_PASSWORD_RE, "$1[REDACTED]$2");
  if (out.length > MAX_STRING_LENGTH) {
    out = `${out.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
  }
  return out;
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactAndTruncateString(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth > MAX_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const sliced = value.slice(0, MAX_ARRAY_LENGTH);
      const out = sliced.map((item) => sanitizeValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_LENGTH) {
        out.push(`[truncated ${value.length - MAX_ARRAY_LENGTH} items]`);
      }
      return out;
    }

    if (value instanceof Error) {
      return {
        name: redactAndTruncateString(String(value.name || "Error")),
        message: redactAndTruncateString(String(value.message || "")),
      };
    }

    const entries = Object.entries(value);
    const limited = entries.slice(0, MAX_OBJECT_KEYS);
    const out = {};
    for (const [k, v] of limited) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1, seen);
      }
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      out._truncatedKeys = entries.length - MAX_OBJECT_KEYS;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function stripStack(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripStack(item, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === "stack") continue;
      out[k] = stripStack(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function safeStringify(entry) {
  try {
    return JSON.stringify(entry);
  } catch (err) {
    return JSON.stringify({
      timestamp: entry.timestamp,
      level: entry.level,
      service: entry.service,
      event: entry.event,
      serializationError: redactAndTruncateString(
        err?.message || "Failed to serialize log entry"
      ),
    });
  }
}

function emit(level, event, meta = {}) {
  if (level === "DEBUG" && process.env.LOG_LEVEL !== "debug") {
    return;
  }

  const safeMeta =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? sanitizeValue(meta)
      : { detail: sanitizeValue(meta) };

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    event,
    ...safeMeta,
  };

  const line = safeStringify(entry);
  if (level === "ERROR" || level === "FATAL") {
    console.error(line);
  } else {
    console.log(line);
  }
  recordTelemetryEvent(stripStack(entry));
}

module.exports = {
  SERVICE_NAME,
  sanitizeValue,
  redactAndTruncateString,
  debug: (event, meta) => emit("DEBUG", event, meta),
  info: (event, meta) => emit("INFO", event, meta),
  warn: (event, meta) => emit("WARN", event, meta),
  error: (event, meta) => emit("ERROR", event, meta),
  fatal: (event, meta) => emit("FATAL", event, meta),
};
