const { recordTelemetryEvent } = require("../services/metrics");

const SERVICE_NAME = "campus-copilot-backend";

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
]);

function sanitizeValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 4) return "[Truncated]";
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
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

  const line = JSON.stringify(entry);
  if (level === "ERROR" || level === "FATAL") {
    console.error(line);
  } else {
    console.log(line);
  }
  recordTelemetryEvent(entry);
}

module.exports = {
  SERVICE_NAME,
  debug: (event, meta) => emit("DEBUG", event, meta),
  info: (event, meta) => emit("INFO", event, meta),
  warn: (event, meta) => emit("WARN", event, meta),
  error: (event, meta) => emit("ERROR", event, meta),
  fatal: (event, meta) => emit("FATAL", event, meta),
};
