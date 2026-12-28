const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const pool = require("../db");
const logger = require("../utils/logger");

const BEARER_RE = /^Bearer\s+(\S+)$/;
const ALLOWED_ROLES = new Set(["Student", "Professor", "Admin"]);

/**
 * Protects internal service-to-service API routes with:
 * 1. X-Internal-Key verified via timingSafeEqual (fail-closed outside NODE_ENV === "test").
 * 2. Scoped HS256 Bearer JWT verified with exp claim.
 * 3. Live DB token_version + is_active check so revoked/deactivated users lose access immediately.
 */
module.exports = async function internalAuthMiddleware(req, res, next) {
  const expectedSecret = process.env.INTERNAL_API_SECRET;
  if (!expectedSecret) {
    if (process.env.NODE_ENV !== "test") {
      logger.error("internal_api_secret_missing", {
        requestId: req.requestId,
        route: req.originalUrl,
      });
      return res
        .status(503)
        .json({ error: "Internal API secret is not configured." });
    }
  } else {
    const providedSecret = req.header("X-Internal-Key") || "";
    const expectedBuf = Buffer.from(expectedSecret, "utf8");
    const providedBuf = Buffer.from(providedSecret, "utf8");

    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      return res
        .status(403)
        .json({ error: "Forbidden: internal access only." });
    }
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    logger.error("internal_jwt_secret_missing", {
      requestId: req.requestId,
    });
    return res
      .status(401)
      .json({ error: "Unauthorized: JWT verification unavailable." });
  }

  const authHeader = req.header("Authorization");
  if (!authHeader || typeof authHeader !== "string") {
    return res
      .status(401)
      .json({ error: "Unauthorized: Bearer token required." });
  }

  const match = BEARER_RE.exec(authHeader.trim());
  if (!match) {
    return res
      .status(401)
      .json({ error: "Unauthorized: invalid Authorization header format." });
  }

  let decoded;
  try {
    decoded = jwt.verify(match[1], jwtSecret, { algorithms: ["HS256"] });
  } catch {
    return res
      .status(401)
      .json({ error: "Unauthorized: invalid or expired token." });
  }

  const userId = Number(decoded?.userId);
  if (
    !decoded ||
    typeof decoded !== "object" ||
    typeof decoded.exp !== "number" ||
    !Number.isInteger(userId) ||
    userId <= 0 ||
    !ALLOWED_ROLES.has(decoded.role)
  ) {
    return res
      .status(401)
      .json({ error: "Unauthorized: invalid token claims." });
  }

  const jwtTokenVersion = Number(decoded.tokenVersion ?? 0);
  if (!Number.isFinite(jwtTokenVersion)) {
    return res
      .status(401)
      .json({ error: "Unauthorized: invalid token claims." });
  }

  try {
    const userRes = await pool.query(
      "SELECT COALESCE(token_version, 0) AS token_version, is_active FROM Users WHERE user_id = $1",
      [userId]
    );
    if (userRes.rows.length === 0 || !userRes.rows[0].is_active) {
      return res
        .status(401)
        .json({ error: "Unauthorized: account is inactive or not found." });
    }
    const dbTokenVersion = Number(userRes.rows[0].token_version ?? 0);
    if (jwtTokenVersion !== dbTokenVersion) {
      return res
        .status(401)
        .json({ error: "Unauthorized: token has been revoked." });
    }
  } catch (err) {
    logger.error("internal_auth_db_error", {
      requestId: req.requestId,
      userId,
      message: err.message,
    });
    return res
      .status(500)
      .json({ error: "Authentication check failed." });
  }

  req.user = {
    userId,
    role: decoded.role,
    studentId: decoded.studentId ?? null,
    professorId: decoded.professorId ?? null,
    entryDate: decoded.entryDate ?? null,
    tokenVersion: jwtTokenVersion,
  };

  return next();
};
