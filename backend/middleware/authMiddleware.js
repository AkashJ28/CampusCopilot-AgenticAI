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
      "SELECT token_version, is_active FROM Users WHERE user_id = $1",
      [userId]
    );
    if (userRes.rows.length === 0 || !userRes.rows[0].is_active) {
      return res.status(401).json({ msg: "Account is inactive or not found." });
    }

    const dbTokenVersion = Number(userRes.rows[0].token_version ?? 0);
    const jwtTokenVersion = Number(decoded.tokenVersion ?? 0);
    if (!Number.isFinite(jwtTokenVersion) || jwtTokenVersion !== dbTokenVersion) {
      return res.status(401).json({ msg: "Token has been revoked." });
    }
  } catch (err) {
    logger.error("auth_middleware_db_error", {
      requestId: req.requestId,
      userId,
      message: err.message,
    });
    return res.status(500).json({ error: "Authentication check failed." });
  }

  req.user = decoded;
  return next();
};
