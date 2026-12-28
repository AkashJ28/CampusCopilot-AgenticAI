const crypto = require("crypto");
const pool = require("../db");
const logger = require("../utils/logger");

const SUPPORTED_PLATFORMS = new Set(["telegram", "whatsapp", "teams"]);
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

let ensureTablesPromise = null;
let lastWebhookPruneAt = 0;
let lastTokenPruneAt = 0;

async function ensureChannelTables() {
  if (!ensureTablesPromise) {
    ensureTablesPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS UserChannels (
          channel_id          SERIAL        PRIMARY KEY,
          user_id             INT           NOT NULL,
          platform            VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
          external_user_id    VARCHAR(255)  NOT NULL,
          external_username   VARCHAR(255),
          is_active           BOOLEAN       NOT NULL DEFAULT TRUE,
          linked_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
          last_interaction_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
          FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE,
          UNIQUE (platform, external_user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_user_channels_user_id
          ON UserChannels(user_id);
        CREATE INDEX IF NOT EXISTS idx_user_channels_lookup
          ON UserChannels(platform, external_user_id)
          WHERE is_active = TRUE;
        CREATE TABLE IF NOT EXISTS ChannelLinkTokens (
          token_id    SERIAL        PRIMARY KEY,
          user_id     INT           NOT NULL,
          platform    VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
          token_hash  VARCHAR(128)  NOT NULL UNIQUE,
          expires_at  TIMESTAMPTZ   NOT NULL,
          used_at     TIMESTAMPTZ,
          created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
          FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_hash
          ON ChannelLinkTokens(token_hash)
          WHERE used_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_user_platform
          ON ChannelLinkTokens(user_id, platform)
          WHERE used_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_expires_at
          ON ChannelLinkTokens(expires_at);
        CREATE TABLE IF NOT EXISTS ProcessedWebhookUpdates (
          platform    VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
          update_id   BIGINT        NOT NULL,
          received_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
          PRIMARY KEY (platform, update_id)
        );
        CREATE INDEX IF NOT EXISTS idx_processed_webhook_updates_received_at
          ON ProcessedWebhookUpdates(received_at);
      `);
    })().catch((err) => {
      ensureTablesPromise = null;
      throw err;
    });
  }
  return ensureTablesPromise;
}

function assertPlatform(platform) {
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(`Unsupported channel platform: ${platform}`);
  }
}

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

function normalizeUpdateId(updateId) {
  if (typeof updateId === "number") {
    if (!Number.isSafeInteger(updateId) || updateId < 0) return null;
    return String(updateId);
  }
  if (typeof updateId === "string" && /^\d+$/.test(updateId)) {
    return updateId;
  }
  return null;
}

function mapUserRowToIdentity(row) {
  const rawVersion = Number(row.token_version);
  return {
    userId: row.user_id,
    role: row.role_name,
    studentId: row.student_id,
    professorId: row.professor_id,
    name: row.name,
    email: row.email,
    entryDate: row.entry_date,
    tokenVersion: Number.isInteger(rawVersion) && rawVersion >= 0 ? rawVersion : 0,
  };
}

const USER_IDENTITY_SELECT = `
  SELECT
    u.user_id, u.email, u.is_active, COALESCE(u.token_version, 0) AS token_version,
    r.role_name,
    s.student_id, s.entry_date,
    p.professor_id,
    COALESCE(s.name, p.name) AS name
  FROM Users u
  JOIN Roles r ON u.role_id = r.role_id
  LEFT JOIN Students s ON u.user_id = s.user_id AND s.is_active = TRUE
  LEFT JOIN Professors p ON u.user_id = p.user_id AND p.is_active = TRUE
`;

async function resolveUserIdentity(platform, externalUserId) {
  assertPlatform(platform);
  const extId = externalUserId === null || externalUserId === undefined
    ? ""
    : String(externalUserId).trim();
  if (!extId) {
    return null;
  }

  await ensureChannelTables();
  const result = await pool.query(
    `SELECT
       u.user_id, u.email, u.is_active, COALESCE(u.token_version, 0) AS token_version,
       r.role_name,
       s.student_id, s.entry_date,
       p.professor_id,
       COALESCE(s.name, p.name) AS name
     FROM UserChannels uc
     JOIN Users u ON uc.user_id = u.user_id
     JOIN Roles r ON u.role_id = r.role_id
     LEFT JOIN Students s ON u.user_id = s.user_id AND s.is_active = TRUE
     LEFT JOIN Professors p ON u.user_id = p.user_id AND p.is_active = TRUE
     WHERE uc.platform = $1
       AND uc.external_user_id = $2
       AND uc.is_active = TRUE
       AND u.is_active = TRUE
     LIMIT 1`,
    [platform, extId]
  );

  if (result.rows.length === 0) {
    return null;
  }

  pool
    .query(
      `UPDATE UserChannels
       SET last_interaction_at = NOW()
       WHERE platform = $1 AND external_user_id = $2`,
      [platform, extId]
    )
    .catch(() => {});

  return mapUserRowToIdentity(result.rows[0]);
}

function maybePruneExpiredLinkTokens() {
  const now = Date.now();
  if (now - lastTokenPruneAt < PRUNE_INTERVAL_MS) return;
  lastTokenPruneAt = now;
  pool
    .query(
      `DELETE FROM ChannelLinkTokens
       WHERE token_id IN (
         SELECT token_id
         FROM ChannelLinkTokens
         WHERE expires_at < NOW() - INTERVAL '1 day'
         LIMIT 500
       )`
    )
    .catch(() => {});
}

function maybePruneProcessedUpdates() {
  const now = Date.now();
  if (now - lastWebhookPruneAt < PRUNE_INTERVAL_MS) return;
  lastWebhookPruneAt = now;
  pool
    .query(
      `DELETE FROM ProcessedWebhookUpdates
       WHERE (platform, update_id) IN (
         SELECT platform, update_id
         FROM ProcessedWebhookUpdates
         WHERE received_at < NOW() - INTERVAL '48 hours'
         LIMIT 500
       )`
    )
    .catch(() => {});
}

async function claimWebhookUpdate(platform, updateId) {
  assertPlatform(platform);
  const normalizedId = normalizeUpdateId(updateId);
  if (normalizedId === null) {
    logger.warn("webhook_update_id_invalid", { platform });
    return false;
  }

  await ensureChannelTables();
  const res = await pool.query(
    `INSERT INTO ProcessedWebhookUpdates (platform, update_id, received_at)
     VALUES ($1, $2::BIGINT, NOW())
     ON CONFLICT (platform, update_id) DO UPDATE
       SET received_at = NOW()
       WHERE ProcessedWebhookUpdates.received_at < NOW() - INTERVAL '24 hours'
     RETURNING update_id`,
    [platform, normalizedId]
  );

  maybePruneProcessedUpdates();
  return (res.rowCount ?? 0) > 0;
}

async function createLinkToken(userId, platform, ttlMinutes = 10, { requestId } = {}) {
  assertPlatform(platform);
  await ensureChannelTables();

  const rawToken = crypto.randomBytes(24).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

  const client = await pool.connect();
  let rollbackErr = null;
  try {
    await client.query("BEGIN");
    // Invalidate prior unused tokens for this (user_id, platform) to prevent buildup
    await client.query(
      `UPDATE ChannelLinkTokens
       SET used_at = NOW()
       WHERE user_id = $1 AND platform = $2 AND used_at IS NULL`,
      [userId, platform]
    );
    await client.query(
      `INSERT INTO ChannelLinkTokens (user_id, platform, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [userId, platform, tokenHash, expiresAt]
    );
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rbErr) {
      rollbackErr = rbErr;
    }
    throw err;
  } finally {
    client.release(rollbackErr || undefined);
  }

  maybePruneExpiredLinkTokens();

  logger.info("channel_link_token_created", {
    requestId,
    userId,
    platform,
    expiresAt: expiresAt.toISOString(),
  });

  return { token: rawToken, expiresAt: expiresAt.toISOString() };
}

async function upsertChannelBinding(
  dbClient,
  { userId, platform, externalUserId, externalUsername }
) {
  await dbClient.query(
    `INSERT INTO UserChannels (
       user_id, platform, external_user_id, external_username, is_active, linked_at, last_interaction_at
     )
     VALUES ($1, $2, $3, $4, TRUE, NOW(), NOW())
     ON CONFLICT (platform, external_user_id)
     DO UPDATE SET
       user_id = EXCLUDED.user_id,
       external_username = EXCLUDED.external_username,
       is_active = TRUE,
       linked_at = NOW(),
       last_interaction_at = NOW()`,
    [userId, platform, String(externalUserId), externalUsername || null]
  );
}

async function consumeLinkToken(
  platform,
  rawToken,
  externalUserId,
  externalUsername,
  { requestId } = {}
) {
  assertPlatform(platform);
  const extId = externalUserId === null || externalUserId === undefined
    ? ""
    : String(externalUserId).trim();
  if (!extId || typeof rawToken !== "string" || !rawToken.trim()) {
    logger.warn("channel_link_invalid_token", {
      requestId,
      platform,
      externalUserId: extId || undefined,
    });
    return { ok: false, reason: "invalid_or_expired_token" };
  }

  await ensureChannelTables();
  const tokenHash = hashToken(rawToken.trim());
  const client = await pool.connect();
  let rollbackErr = null;

  try {
    await client.query("BEGIN");
    const tokenRes = await client.query(
      `SELECT token_id, user_id
       FROM ChannelLinkTokens
       WHERE platform = $1
         AND token_hash = $2
         AND used_at IS NULL
         AND expires_at > NOW()
       FOR UPDATE`,
      [platform, tokenHash]
    );

    if (tokenRes.rows.length === 0) {
      await client.query("ROLLBACK");
      logger.warn("channel_link_invalid_token", {
        requestId,
        platform,
        externalUserId: extId,
      });
      return { ok: false, reason: "invalid_or_expired_token" };
    }

    const { token_id: tokenId, user_id: userId } = tokenRes.rows[0];

    const userRes = await client.query(
      `${USER_IDENTITY_SELECT} WHERE u.user_id = $1 AND u.is_active = TRUE`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      logger.warn("channel_link_failed", {
        requestId,
        platform,
        userId,
        reason: "account_inactive",
      });
      return { ok: false, reason: "account_inactive" };
    }

    await client.query(
      `UPDATE ChannelLinkTokens SET used_at = NOW() WHERE token_id = $1`,
      [tokenId]
    );

    await upsertChannelBinding(client, {
      userId,
      platform,
      externalUserId: extId,
      externalUsername,
    });

    await client.query("COMMIT");

    logger.info("channel_link_succeeded", {
      requestId,
      platform,
      userId,
      externalUserId: extId,
    });

    return { ok: true, user: mapUserRowToIdentity(userRes.rows[0]) };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rbErr) {
      rollbackErr = rbErr;
    }
    throw err;
  } finally {
    client.release(rollbackErr || undefined);
  }
}

async function unlinkChannel(platform, externalUserId, { requestId } = {}) {
  assertPlatform(platform);
  const extId = externalUserId === null || externalUserId === undefined
    ? ""
    : String(externalUserId).trim();
  if (!extId) return false;

  await ensureChannelTables();
  const res = await pool.query(
    `UPDATE UserChannels
     SET is_active = FALSE
     WHERE platform = $1 AND external_user_id = $2 AND is_active = TRUE`,
    [platform, extId]
  );
  const removed = (res.rowCount ?? 0) > 0;
  if (removed) {
    logger.info("channel_unlinked", {
      requestId,
      platform,
      externalUserId: extId,
      source: "telegram",
    });
  }
  return removed;
}

async function unlinkChannelByUserAndPlatform(userId, platform, { requestId } = {}) {
  assertPlatform(platform);
  await ensureChannelTables();
  const res = await pool.query(
    `DELETE FROM UserChannels
     WHERE user_id = $1 AND platform = $2`,
    [userId, platform]
  );
  const removedCount = res.rowCount ?? 0;
  if (removedCount > 0) {
    logger.info("channel_unlinked", {
      requestId,
      userId,
      platform,
      removedCount,
      source: "web",
    });
  }
  return removedCount;
}

async function revokeAllUserChannelsAndTokens(userId, dbClient) {
  const executor =
    dbClient && typeof dbClient.query === "function" ? dbClient : pool;
  if (executor === pool) {
    await ensureChannelTables();
  }

  const channelsRes = await executor.query(
    `DELETE FROM UserChannels WHERE user_id = $1`,
    [userId]
  );
  const tokensRes = await executor.query(
    `UPDATE ChannelLinkTokens
     SET used_at = NOW()
     WHERE user_id = $1 AND used_at IS NULL`,
    [userId]
  );

  const channelsRevoked = channelsRes.rowCount ?? 0;
  const tokensRevoked = tokensRes.rowCount ?? 0;

  logger.info("user_channels_and_tokens_revoked", {
    userId,
    channelsRevoked,
    tokensRevoked,
  });

  return { channelsRevoked, tokensRevoked };
}

async function getLinkedChannelsForUser(userId) {
  await ensureChannelTables();
  const res = await pool.query(
    `SELECT channel_id, platform, external_username, linked_at, last_interaction_at
     FROM UserChannels
     WHERE user_id = $1 AND is_active = TRUE
     ORDER BY linked_at DESC`,
    [userId]
  );
  return res.rows;
}

function _resetForTests() {
  ensureTablesPromise = null;
  lastWebhookPruneAt = 0;
  lastTokenPruneAt = 0;
}

module.exports = {
  SUPPORTED_PLATFORMS,
  ensureChannelTables,
  resolveUserIdentity,
  claimWebhookUpdate,
  createLinkToken,
  consumeLinkToken,
  unlinkChannel,
  unlinkChannelByUserAndPlatform,
  revokeAllUserChannelsAndTokens,
  getLinkedChannelsForUser,
  _resetForTests,
};
