require("dotenv").config();
const { Pool } = require("pg");
const logger = require("./utils/logger");
const { sendCriticalAlert } = require("./services/notifier");

function resolveSslConfig() {
  if (process.env.DB_SSL === "true") {
    return { rejectUnauthorized: false };
  }
  if (process.env.DB_SSL === "false") {
    return false;
  }

  const dbUrl = process.env.DATABASE_URL || "";
  if (dbUrl.includes("sslmode=disable")) {
    return false;
  }
  if (dbUrl.includes("sslmode=require")) {
    return { rejectUnauthorized: false };
  }

  const isLocalDb =
    dbUrl.includes("localhost") || dbUrl.includes("127.0.0.1");
  if (process.env.NODE_ENV === "production" && !isLocalDb) {
    return { rejectUnauthorized: false };
  }
  return false;
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: resolveSslConfig(),
});

pool.on("error", (err) => {
  logger.error("postgres_pool_error", { message: err.message });
  sendCriticalAlert(
    "postgres_pool_error",
    "PostgreSQL Pool Error",
    { message: err.message },
    { remediable: false, runbookHint: "Check Neon/PostgreSQL connectivity and pool limits." }
  ).catch(() => {});
});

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

module.exports = pool;
