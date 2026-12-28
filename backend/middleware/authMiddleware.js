const jwt = require("jsonwebtoken");
require("dotenv").config();
const pool = require("../db");
const logger = require("../utils/logger");

const BEARER_RE = /^Bearer\s+(\S+)$/;

module.exports = async function authMiddleware(req, res, next) {
  const authHeader = req.header("Authorization");

  if (!authHeader || typeof authHeader !== "string") {
    return res.status(401).json({ msg: "No token, authorization denied." });
  }

  const match = BEARER_RE.exec(authHeader.trim());
  if (!match) {
    return res.status(401).json({ msg: "Token format is invalid." });
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    logger.error("auth_jwt_secret_missing", { requestId: req.requestId });
    return res.status(503).json({ error: "Authentication is not configured." });
  }

  let decoded;
  try {
    decoded = jwt.verify(match[1], jwtSecret, { algorithms: ["HS256"] });
  } catch {
    return res.status(401).json({ msg: "Token is not valid." });
  }

  const userId = Number(decoded?.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(401).json({ msg: "Token is not valid." });
  }

  try {
    const userRes = await pool.query(
      `SELECT
         u.user_id, u.email, u.is_active, COALESCE(u.token_version, 0) AS token_version,
         r.role_name,
         s.student_id, s.entry_date,
         p.professor_id,
         COALESCE(s.name, p.name) AS name
       FROM Users u
       JOIN Roles r ON u.role_id = r.role_id
       LEFT JOIN Students s ON u.user_id = s.user_id AND s.is_active = TRUE
       LEFT JOIN Professors p ON u.user_id = p.user_id AND p.is_active = TRUE
       WHERE u.user_id = $1`,
      [userId]
    );
    if (userRes.rows.length === 0 || !userRes.rows[0].is_active) {
      return res.status(401).json({ msg: "Account is inactive or not found." });
    }

    const row = userRes.rows[0];
    const dbTokenVersion = Number(row.token_version ?? 0);
    const jwtTokenVersion = Number(decoded.tokenVersion ?? 0);
    if (!Number.isFinite(jwtTokenVersion) || jwtTokenVersion !== dbTokenVersion) {
      return res.status(401).json({ msg: "Token has been revoked." });
    }

    // Hydrate identity strictly from live DB row so login JWT stays minimal (userId + tokenVersion).
    req.user = {
      userId: Number(row.user_id ?? userId),
      role: row.role_name,
      studentId: row.student_id ?? null,
      professorId: row.professor_id ?? null,
      name: row.name ?? null,
      email: row.email ?? null,
      entryDate: row.entry_date ?? null,
      tokenVersion: dbTokenVersion,
    };
  } catch (err) {
    logger.error("auth_middleware_db_error", {
      requestId: req.requestId,
      userId,
      message: err.message,
    });
    return res.status(500).json({ error: "Authentication check failed." });
  }

  return next();
};
