require("dotenv").config();
const { Pool } = require("pg");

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

pool.connect((err, client, release) => {
  if (err) {
    return console.error("❌ DB connection error:", err.stack);
  }
  console.log("✅ Connected to PostgreSQL!");
  client.query("SELECT NOW()", (err, result) => {
    release();
    if (err) {
      return console.error("Error running test query:", err.stack);
    }
  });
});

module.exports = pool;
