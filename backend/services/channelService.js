const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const pool = require("../db");

const SUPPORTED_PLATFORMS = new Set(["telegram", "whatsapp", "teams"]);

let ensureTablesPromise = null;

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

function mapUserRowToIdentity(row) {
  return {
    userId: row.user_id,
    role: row.role_name,
    studentId: row.student_id,
    professorId: row.professor_id,
    name: row.name,
    email: row.email,
    entryDate: row.entry_date,
  };
}

const USER_IDENTITY_SELECT = `
  SELECT
    u.user_id, u.email, u.password_hash, u.is_active,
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
  await ensureChannelTables();
  const result = await pool.query(
    `SELECT
       u.user_id, u.email, u.is_active,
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
    [platform, String(externalUserId)]
  );

  if (result.rows.length === 0) {
    return null;
  }

  pool
    .query(
      `UPDATE UserChannels
       SET last_interaction_at = NOW()
       WHERE platform = $1 AND external_user_id = $2`,
      [platform, String(externalUserId)]
    )
    .catch(() => {});

  return mapUserRowToIdentity(result.rows[0]);
}

async function createLinkToken(userId, platform, ttlMinutes = 10) {
  assertPlatform(platform);
  await ensureChannelTables();
  const rawToken = crypto.randomBytes(18).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

  await pool.query(
    `INSERT INTO ChannelLinkTokens (user_id, platform, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [userId, platform, tokenHash, expiresAt]
  );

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
  externalUsername
) {
  assertPlatform(platform);
  await ensureChannelTables();
  const tokenHash = hashToken(rawToken);
  const client = await pool.connect();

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
      return { ok: false, reason: "invalid_or_expired_token" };
    }

    const { token_id: tokenId, user_id: userId } = tokenRes.rows[0];

    await client.query(
      `UPDATE ChannelLinkTokens SET used_at = NOW() WHERE token_id = $1`,
      [tokenId]
    );

    await upsertChannelBinding(client, {
      userId,
      platform,
      externalUserId,
      externalUsername,
    });

    const userRes = await client.query(
      `${USER_IDENTITY_SELECT} WHERE u.user_id = $1 AND u.is_active = TRUE`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "account_inactive" };
    }

    await client.query("COMMIT");
    return { ok: true, user: mapUserRowToIdentity(userRes.rows[0]) };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function linkByCredentials(
  platform,
  email,
  password,
  externalUserId,
  externalUsername
) {
  assertPlatform(platform);
  await ensureChannelTables();
  const userRes = await pool.query(
    `${USER_IDENTITY_SELECT} WHERE LOWER(u.email) = LOWER($1) LIMIT 1`,
    [String(email).trim()]
  );

  if (userRes.rows.length === 0) {
    return { ok: false, reason: "invalid_credentials" };
  }

  const row = userRes.rows[0];
  if (!row.is_active) {
    return { ok: false, reason: "account_inactive" };
  }

  const isMatch = await bcrypt.compare(String(password), row.password_hash);
  if (!isMatch) {
    return { ok: false, reason: "invalid_credentials" };
  }

  await upsertChannelBinding(pool, {
    userId: row.user_id,
    platform,
    externalUserId,
    externalUsername,
  });

  return { ok: true, user: mapUserRowToIdentity(row) };
}

async function unlinkChannel(platform, externalUserId) {
  assertPlatform(platform);
  await ensureChannelTables();
  const res = await pool.query(
    `UPDATE UserChannels
     SET is_active = FALSE
     WHERE platform = $1 AND external_user_id = $2 AND is_active = TRUE`,
    [platform, String(externalUserId)]
  );
  return res.rowCount > 0;
}

async function getLinkedChannelsForUser(userId) {
  await ensureChannelTables();
  const res = await pool.query(
    `SELECT platform, external_username, linked_at, last_interaction_at
     FROM UserChannels
     WHERE user_id = $1 AND is_active = TRUE
     ORDER BY linked_at DESC`,
    [userId]
  );
  return res.rows;
}

module.exports = {
  SUPPORTED_PLATFORMS,
  resolveUserIdentity,
  createLinkToken,
  consumeLinkToken,
  linkByCredentials,
  unlinkChannel,
  getLinkedChannelsForUser,
};
