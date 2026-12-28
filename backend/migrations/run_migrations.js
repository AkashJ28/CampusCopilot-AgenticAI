const fs = require("fs");
const path = require("path");
const pool = require("../db");
const logger = require("../utils/logger");

// Arbitrary constant BIGINT key to serialize migrations across concurrent replicas.
const MIGRATION_ADVISORY_LOCK_ID = "748392015";

async function safeRollback(client) {
  try {
    await client.query("ROLLBACK");
    return null;
  } catch (err) {
    return err;
  }
}

async function runMigrations({ migrationsDir = __dirname, dbPool = pool } = {}) {
  const client = await dbPool.connect();
  let lockAcquired = false;
  let fatalClientErr = null;
  const applied = [];

  try {
    await client.query("SELECT pg_advisory_lock($1)", [
      MIGRATION_ADVISORY_LOCK_ID,
    ]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await client.query(
      "SELECT filename FROM schema_migrations"
    );
    const appliedSet = new Set(appliedRes.rows.map((r) => r.filename));

    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const filename of files) {
      if (appliedSet.has(filename)) continue;

      const sql = fs.readFileSync(path.join(migrationsDir, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [filename]
        );
        await client.query("COMMIT");
        applied.push(filename);
        logger.info("migration_applied", { filename });
      } catch (err) {
        const rbErr = await safeRollback(client);
        if (rbErr) fatalClientErr = rbErr;
        throw err;
      }
    }

    return applied;
  } finally {
    if (lockAcquired && !fatalClientErr) {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [
          MIGRATION_ADVISORY_LOCK_ID,
        ]);
      } catch (unlockErr) {
        fatalClientErr = unlockErr;
      }
    }
    client.release(fatalClientErr || undefined);
  }
}

if (require.main === module) {
  runMigrations()
    .then((applied) => {
      logger.info("migrations_complete", { appliedCount: applied.length, applied });
    })
    .catch((err) => {
      logger.error("migrations_failed", { message: err.message });
      process.exitCode = 1;
    })
    .finally(() => {
      Promise.resolve(pool.end()).catch(() => {});
    });
}

module.exports = {
  runMigrations,
  MIGRATION_ADVISORY_LOCK_ID,
};
