/**
 * Lightweight in-memory fixed-window rate limiter middleware.
 * Can be disabled via ENABLE_RATE_LIMIT=false (e.g. for local benchmark suites).
 */
function createRateLimiter({ windowMs, max, message, keyGenerator, onLimitReached } = {}) {
  const hits = new Map();
  const effectiveWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 15 * 60 * 1000;
  const effectiveMax = Number.isFinite(max) && max > 0 ? max : 30;
  const errorMessage = message || "Too many requests. Please try again later.";
  const getKey = keyGenerator || ((req) => req.ip || req.socket?.remoteAddress || "unknown");

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, effectiveWindowMs);

  // Allow Node to exit cleanly even if this interval is active
  if (typeof cleanupInterval.unref === "function") {
    cleanupInterval.unref();
  }

  return function rateLimiter(req, res, next) {
    if (process.env.ENABLE_RATE_LIMIT === "false") {
      return next();
    }

    const now = Date.now();
    const key = String(getKey(req));
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + effectiveWindowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, effectiveMax - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader("RateLimit-Limit", String(effectiveMax));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(resetSeconds));

    if (entry.count > effectiveMax) {
      res.setHeader("Retry-After", String(resetSeconds));
      if (typeof onLimitReached === "function") {
        try {
          Promise.resolve(
            onLimitReached(req, key, {
              count: entry.count,
              max: effectiveMax,
              resetSeconds,
            })
          ).catch(() => {});
        } catch {
          // Non-blocking: alert failures must never break rate-limit responses
        }
      }
      return res.status(429).json({ error: errorMessage });
    }

    return next();
  };
}

module.exports = { createRateLimiter };
