// Import required modules and dependencies
const express = require("express");
const router = express.Router();
const pool = require("../db");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { DateTime } = require("luxon");
require("dotenv").config();
const authMiddleware = require("../middleware/authMiddleware");
const { createLoginLockout } = require("../middleware/rateLimiter");
const channelService = require("../services/channelService");
const logger = require("../utils/logger");
const { sendCriticalAlert } = require("../services/notifier");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;

function getSafePath(req) {
  return String(req.originalUrl || req.url || "").split("?")[0];
}

function getPositiveIntEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

const loginLockout = createLoginLockout({
  maxAttempts: getPositiveIntEnv("LOGIN_LOCKOUT_MAX_ATTEMPTS", 5),
  windowMs: getPositiveIntEnv("LOGIN_LOCKOUT_WINDOW_MINUTES", 15) * 60 * 1000,
  lockoutMs: getPositiveIntEnv("LOGIN_LOCKOUT_DURATION_MINUTES", 15) * 60 * 1000,
  onLockout: (req, info) => {
    sendCriticalAlert(
      "auth_email_lockout",
      "Per-Email Login Lockout Triggered",
      {
        route: getSafePath(req),
        emailHashPrefix: info.emailHashPrefix,
        count: info.count,
        maxAttempts: info.maxAttempts,
        retryAfterSeconds: info.retryAfterSeconds,
        requestId: req?.requestId,
      },
      {
        severity: "WARNING",
        remediable: false,
        runbookHint: "Review repeated failed login attempts against a targeted email hash prefix.",
      }
    ).catch(() => {});
  },
});

let dummyHashPromise = null;
function getDummyHash() {
  if (!dummyHashPromise) {
    dummyHashPromise = bcrypt.hash(
      "campus-copilot-dummy-constant-time-check",
      10
    );
  }
  return dummyHashPromise;
}

function isValidEmail(email) {
  return (
    typeof email === "string" &&
    email.trim().length > 0 &&
    email.trim().length <= 254 &&
    EMAIL_RE.test(email.trim())
  );
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

async function safeRollback(client) {
  try {
    await client.query("ROLLBACK");
    return null;
  } catch (rollbackErr) {
    return rollbackErr;
  }
}

// =======================================================
// REGISTER NEW USER
// =======================================================
router.post("/register", async (req, res) => {
  if (process.env.ALLOW_PUBLIC_REGISTER !== "true") {
    return res.status(403).json({ error: "Public registration is disabled." });
  }

  const { email, password, name, department, role, entry_date } =
    req.body && typeof req.body === "object" ? req.body : {};

  // Basic type & presence validation
  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    typeof name !== "string" ||
    typeof role !== "string"
  ) {
    return res
      .status(400)
      .json({ error: "Please provide email, password, name, and role." });
  }

  if (role !== "Student") {
    return res
      .status(403)
      .json({ error: "Only Student self-registration is permitted." });
  }

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Please provide a valid email." });
  }
  if (password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
    return res.status(400).json({
      error: `Password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
    });
  }
  const trimmedName = name.trim();
  if (trimmedName.length === 0 || trimmedName.length > 255) {
    return res.status(400).json({ error: "Please provide a valid name." });
  }
  if (
    department !== undefined &&
    department !== null &&
    (typeof department !== "string" || department.trim().length > 255)
  ) {
    return res.status(400).json({ error: "Invalid department value." });
  }
  if (
    typeof entry_date !== "string" ||
    !DATE_RE.test(entry_date) ||
    !DateTime.fromISO(entry_date, { zone: "utc" }).isValid
  ) {
    return res.status(400).json({
      error: "Please provide a valid entry_date (YYYY-MM-DD) for students.",
    });
  }

  const normalizedEmail = normalizeEmail(email);
  const safeDepartment =
    typeof department === "string" && department.trim().length > 0
      ? department.trim()
      : null;

  const client = await pool.connect();
  let rollbackErr = null;
  try {
    await client.query("BEGIN");

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const roleResult = await client.query(
      "SELECT role_id FROM Roles WHERE role_name = $1",
      ["Student"]
    );
    if (roleResult.rows.length === 0) {
      rollbackErr = await safeRollback(client);
      return res.status(400).json({ error: "Invalid role specified." });
    }

    const roleId = roleResult.rows[0].role_id;

    const userInsertQuery =
      "INSERT INTO Users (email, password_hash, role_id) VALUES ($1, $2, $3) RETURNING user_id";
    const userResult = await client.query(userInsertQuery, [
      normalizedEmail,
      hashedPassword,
      roleId,
    ]);
    const newUserId = userResult.rows[0].user_id;

    await client.query(
      "INSERT INTO Students (user_id, name, department, entry_date) VALUES ($1, $2, $3, $4)",
      [newUserId, trimmedName, safeDepartment, entry_date]
    );

    await client.query("COMMIT");
    logger.info("auth_register_success", {
      requestId: req.requestId,
      userId: newUserId,
      role: "Student",
    });
    return res
      .status(201)
      .json({ message: "User registered successfully as a Student!" });
  } catch (err) {
    rollbackErr = await safeRollback(client);
    if (err.code === "23505") {
      return res
        .status(400)
        .json({ error: "An account with this email already exists." });
    }
    logger.error("auth_register_db_error", {
      requestId: req.requestId,
      route: getSafePath(req),
      message: err.message,
    });
    sendCriticalAlert(
      "auth_db_error",
      "Auth Route Database Error",
      {
        requestId: req.requestId,
        route: getSafePath(req),
        errorCode: err?.code || "DB_ERROR",
        errorType: err?.name || "Error",
      },
      { remediable: false }
    ).catch(() => {});
    return res.status(500).send("Server error during registration");
  } finally {
    client.release(rollbackErr || undefined);
  }
});

// =======================================================
// USER LOGIN
// =======================================================
router.post("/login", async (req, res) => {
  const { email, password } =
    req.body && typeof req.body === "object" ? req.body : {};

  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    email.trim().length === 0 ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LEN
  ) {
    return res
      .status(400)
      .json({ error: "Please provide valid email and password." });
  }

  if (!process.env.JWT_SECRET) {
    logger.error("auth_jwt_secret_missing", { requestId: req.requestId });
    return res.status(503).json({ error: "Authentication is not configured." });
  }

  const normalizedEmail = normalizeEmail(email);

  const lockState = loginLockout.check(normalizedEmail);
  if (lockState.locked) {
    res.setHeader("Retry-After", String(lockState.retryAfterSeconds));
    logger.warn("auth_login_locked", {
      requestId: req.requestId,
      retryAfterSeconds: lockState.retryAfterSeconds,
    });
    return res.status(429).json({
      error: "Too many failed login attempts for this account. Please try again later.",
    });
  }

  try {
    const userResult = await pool.query(
      `SELECT
        u.user_id, u.email, u.password_hash, u.is_active, u.token_version,
        r.role_name,
        s.student_id, s.entry_date,
        p.professor_id,
        COALESCE(s.name, p.name) as name
      FROM Users u
      JOIN Roles r ON u.role_id = r.role_id
      LEFT JOIN Students s ON u.user_id = s.user_id AND s.is_active = TRUE
      LEFT JOIN Professors p ON u.user_id = p.user_id AND p.is_active = TRUE
      WHERE LOWER(u.email) = LOWER($1)`,
      [normalizedEmail]
    );

    if (userResult.rows.length === 0) {
      await bcrypt.compare(password, await getDummyHash());
      const failState = loginLockout.recordFailure(normalizedEmail, req);
      logger.warn("auth_login_failed", {
        requestId: req.requestId,
        reason: "user_not_found",
      });
      if (failState.locked) {
        res.setHeader("Retry-After", String(failState.retryAfterSeconds));
        return res.status(429).json({
          error: "Too many failed login attempts for this account. Please try again later.",
        });
      }
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const user = userResult.rows[0];

    // Verify password BEFORE checking is_active to prevent account-status oracle
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      const failState = loginLockout.recordFailure(normalizedEmail, req);
      logger.warn("auth_login_failed", {
        requestId: req.requestId,
        userId: user.user_id,
        reason: "invalid_password",
      });
      if (failState.locked) {
        res.setHeader("Retry-After", String(failState.retryAfterSeconds));
        return res.status(429).json({
          error: "Too many failed login attempts for this account. Please try again later.",
        });
      }
      return res.status(401).json({ error: "Invalid credentials" });
    }

    if (!user.is_active) {
      logger.warn("auth_login_failed", {
        requestId: req.requestId,
        userId: user.user_id,
        reason: "account_inactive",
      });
      return res.status(403).json({ error: "Account is inactive." });
    }

    loginLockout.recordSuccess(normalizedEmail);

    const tokenVersion = Number(user.token_version ?? 0);
    // Keep signed JWT minimal (userId + tokenVersion); authMiddleware hydrates mutable claims from DB.
    const jwtClaims = {
      userId: user.user_id,
      tokenVersion,
    };

    const userProfile = {
      userId: user.user_id,
      role: user.role_name,
      studentId: user.student_id,
      professorId: user.professor_id,
      name: user.name,
      email: user.email,
      entryDate: user.entry_date,
      tokenVersion,
    };

    const token = jwt.sign(jwtClaims, process.env.JWT_SECRET, {
      expiresIn: "3h",
      algorithm: "HS256",
    });

    logger.info("auth_login_success", {
      requestId: req.requestId,
      userId: user.user_id,
      role: user.role_name,
    });

    return res.json({ token, user: userProfile });
  } catch (err) {
    logger.error("auth_login_db_error", {
      requestId: req.requestId,
      route: getSafePath(req),
      message: err.message,
    });
    sendCriticalAlert(
      "auth_db_error",
      "Auth Route Database Error",
      {
        requestId: req.requestId,
        route: getSafePath(req),
        errorCode: err?.code || "DB_ERROR",
        errorType: err?.name || "Error",
      },
      { remediable: false }
    ).catch(() => {});
    return res.status(500).send("Server Error during login");
  }
});

// =======================================================
// Password Change Route
// =======================================================
router.post("/change-password", authMiddleware, async (req, res) => {
  const { oldPassword, newPassword, confirmNewPassword } =
    req.body && typeof req.body === "object" ? req.body : {};
  const userId = req.user.userId;

  if (
    typeof oldPassword !== "string" ||
    typeof newPassword !== "string" ||
    typeof confirmNewPassword !== "string" ||
    oldPassword.length === 0
  ) {
    return res.status(400).json({
      error: "Please provide oldPassword, newPassword, and confirmNewPassword.",
    });
  }
  if (newPassword !== confirmNewPassword) {
    return res.status(400).json({ error: "New passwords do not match." });
  }
  if (
    newPassword.length < MIN_PASSWORD_LEN ||
    newPassword.length > MAX_PASSWORD_LEN
  ) {
    return res.status(400).json({
      error: `New password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
    });
  }
  if (newPassword === oldPassword) {
    return res
      .status(400)
      .json({ error: "New password must be different from old password." });
  }

  const client = await pool.connect();
  let rollbackErr = null;
  try {
    await client.query("BEGIN");

    const userResult = await client.query(
      "SELECT password_hash FROM Users WHERE user_id = $1 FOR UPDATE",
      [userId]
    );
    if (userResult.rows.length === 0) {
      rollbackErr = await safeRollback(client);
      return res.status(404).json({ error: "User not found." });
    }

    const storedHash = userResult.rows[0].password_hash;
    const isMatch = await bcrypt.compare(oldPassword, storedHash);
    if (!isMatch) {
      rollbackErr = await safeRollback(client);
      logger.warn("auth_change_password_failed", {
        requestId: req.requestId,
        userId,
        reason: "invalid_old_password",
      });
      return res.status(401).json({ error: "Incorrect old password." });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedNewPassword = await bcrypt.hash(newPassword, salt);

    await client.query(
      `UPDATE Users
       SET password_hash = $1,
           token_version = COALESCE(token_version, 0) + 1,
           updated_at = NOW()
       WHERE user_id = $2`,
      [hashedNewPassword, userId]
    );

    await channelService.revokeAllUserChannelsAndTokens(userId, client);

    await client.query("COMMIT");

    logger.info("auth_password_changed", {
      requestId: req.requestId,
      userId,
    });

    return res.json({ message: "Password updated successfully." });
  } catch (err) {
    rollbackErr = await safeRollback(client);
    logger.error("auth_change_password_db_error", {
      requestId: req.requestId,
      route: getSafePath(req),
      userId,
      message: err.message,
    });
    sendCriticalAlert(
      "auth_db_error",
      "Auth Route Database Error",
      {
        requestId: req.requestId,
        route: getSafePath(req),
        errorCode: err?.code || "DB_ERROR",
        errorType: err?.name || "Error",
      },
      { remediable: false }
    ).catch(() => {});
    return res.status(500).send("Server error changing password");
  } finally {
    client.release(rollbackErr || undefined);
  }
});

router.loginLockout = loginLockout;

module.exports = router;
