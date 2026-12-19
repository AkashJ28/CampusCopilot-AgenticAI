const crypto = require("crypto");

/**
 * Protects internal service-to-service API routes when INTERNAL_API_SECRET is configured.
 * If INTERNAL_API_SECRET is unset (typical local laptop setup), requests pass through.
 */
module.exports = function internalAuthMiddleware(req, res, next) {
  const expectedSecret = process.env.INTERNAL_API_SECRET;
  if (!expectedSecret) {
    return next();
  }

  const providedSecret = req.header("X-Internal-Key") || "";
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  const providedBuf = Buffer.from(providedSecret, "utf8");

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return res.status(403).json({ error: "Forbidden: internal access only." });
  }

  return next();
};
