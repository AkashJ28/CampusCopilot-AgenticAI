require("dotenv").config();
const { Pool } = require("pg");
const logger = require("./utils/logger");
const { sendCriticalAlert } = require("./services/notifier");

function parsePositiveIntEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

function buildVerifiedSsl() {
  const ssl = { rejectUnauthorized: true };
  if (process.env.DB_SSL_CA) {
    ssl.ca = process.env.DB_SSL_CA.replace(/\\n/g, "\n");
  }
  return ssl;
}

function parseDatabaseUrl(rawDbUrl) {
  if (!rawDbUrl || typeof rawDbUrl !== "string") return null;
  try {
    return new URL(rawDbUrl);
  } catch {
    return null;
  }
}

function isLocalHostname(hostname) {
  if (!hostname) return false;
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

function resolveSslConfig(rawDbUrl = process.env.DATABASE_URL) {
  if (process.env.DB_SSL === "false") {
    return false;
  }
  if (process.env.DB_SSL === "true") {
    return buildVerifiedSsl();
  }

  const parsed = parseDatabaseUrl(rawDbUrl);
  if (!parsed) {
    return process.env.NODE_ENV === "production" ? buildVerifiedSsl() : false;
  }

  const isLocal = isLocalHostname(parsed.hostname);
  const sslMode = (parsed.searchParams.get("sslmode") || "").toLowerCase();

  if (sslMode === "disable") {
    return isLocal ? false : buildVerifiedSsl();
  }

  if (
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full" ||
    sslMode === "prefer"
  ) {
    return buildVerifiedSsl();
  }

  return isLocal ? false : buildVerifiedSsl();
}

function stripSslQueryParams(rawDbUrl) {
  const parsed = parseDatabaseUrl(rawDbUrl);
  if (!parsed) return rawDbUrl;
  parsed.searchParams.delete("sslmode");
  parsed.searchParams.delete("ssl");
  return parsed.toString();
}

function buildPoolConfig(rawDbUrl = process.env.DATABASE_URL) {
  const ssl = resolveSslConfig(rawDbUrl);
  const connectionString = rawDbUrl ? stripSslQueryParams(rawDbUrl) : rawDbUrl;
  const statementTimeout = parsePositiveIntEnv("DB_STATEMENT_TIMEOUT_MS", 15000);

  return {
    connectionString,
    ssl,
    max: parsePositiveIntEnv("DB_POOL_MAX", 10),
    idleTimeoutMillis: parsePositiveIntEnv("DB_POOL_IDLE_TIMEOUT_MS", 30000),
    connectionTimeoutMillis: parsePositiveIntEnv("DB_POOL_CONNECT_TIMEOUT_MS", 5000),
    statement_timeout: statementTimeout,
    lock_timeout: parsePositiveIntEnv("DB_LOCK_TIMEOUT_MS", 5000),
    idle_in_transaction_session_timeout: parsePositiveIntEnv(
      "DB_IDLE_TX_TIMEOUT_MS",
      30000
    ),
    query_timeout: parsePositiveIntEnv("DB_QUERY_TIMEOUT_MS", statementTimeout + 5000),
  };
}

const pool = new Pool(buildPoolConfig());

pool.on("error", (err) => {
  logger.error("postgres_pool_error", { message: err.message });
  sendCriticalAlert(
    "postgres_pool_error",
    "PostgreSQL Pool Error",
    {
      errorCode: err?.code || "PG_POOL_ERROR",
      errorType: err?.name || "Error",
    },
    { remediable: false, runbookHint: "Check Neon/PostgreSQL connectivity and pool limits." }
  ).catch(() => {});
});

if (process.env.NODE_ENV !== "test" && process.env.DATABASE_URL) {
  pool.connect((err, client, release) => {
    if (err) {
      return logger.error("postgres_startup_connect_error", { message: err.message });
    }
    logger.info("postgres_connected");
    client.query("SELECT NOW()", (queryErr) => {
      release();
      if (queryErr) {
        return logger.error("postgres_startup_query_error", { message: queryErr.message });
      }
    });
  });
}

pool.resolveSslConfig = resolveSslConfig;
pool.buildPoolConfig = buildPoolConfig;

module.exports = pool;
