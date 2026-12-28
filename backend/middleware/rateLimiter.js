const crypto = require("crypto");

let warnedDisableInProd = false;

/**
 * Returns true only when ENABLE_RATE_LIMIT=false outside production.
 * In production, rate limiting and daily AI caps cannot be disabled via env flag.
 */
function isRateLimitDisabled() {
  if (process.env.ENABLE_RATE_LIMIT !== "false") {
    return false;
  }
  if (process.env.NODE_ENV === "production") {
    if (!warnedDisableInProd) {
      warnedDisableInProd = true;
      process.stderr.write(
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "ERROR",
          service: "campus-copilot-backend",
          event: "rate_limit_disable_blocked_in_production",
          message:
            "ENABLE_RATE_LIMIT=false is ignored when NODE_ENV=production.",
        })}\n`
      );
    }
    return false;
  }
  return true;
}

function evictExpiredOrOldest(map, now, maxKeys) {
  if (map.size < maxKeys) return;
  for (const [k, v] of map.entries()) {
    const expiry = v.lockedUntil > v.resetAt ? v.lockedUntil : v.resetAt;
    if (expiry <= now) {
      map.delete(k);
    }
  }
  while (map.size >= maxKeys) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * Lightweight bounded in-memory fixed-window rate limiter middleware.
 * Can be disabled via ENABLE_RATE_LIMIT=false only outside NODE_ENV=production.
 */
function createRateLimiter({
  windowMs,
  max,
  maxKeys,
  message,
  keyGenerator,
  onLimitReached,
} = {}) {
  const hits = new Map();
  const effectiveWindowMs =
    Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 15 * 60 * 1000;
  const effectiveMax = Number.isFinite(max) && max > 0 ? max : 30;
  const effectiveMaxKeys =
    Number.isInteger(maxKeys) && maxKeys > 0 ? maxKeys : 5000;
  const errorMessage = message || "Too many requests. Please try again later.";
  const getKey =
    keyGenerator || ((req) => req.ip || req.socket?.remoteAddress || "unknown");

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
    if (isRateLimitDisabled()) {
      return next();
    }

    const now = Date.now();
    const key = String(getKey(req));
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      evictExpiredOrOldest(hits, now, effectiveMaxKeys);
      entry = { count: 0, resetAt: now + effectiveWindowMs, lockedUntil: 0 };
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

/**
 * Bounded per-email login failure lockout tracker.
 * Stores SHA-256 digests of normalized emails so raw addresses are not retained in memory.
 * Tracks failed attempts uniformly regardless of account existence (oracle-resistant).
 */
function createLoginLockout({
  maxAttempts,
  windowMs,
  lockoutMs,
  maxKeys,
  onLockout,
} = {}) {
  const attempts = new Map();
  const effectiveWindowMs =
    Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 15 * 60 * 1000;
  const effectiveLockoutMs =
    Number.isFinite(lockoutMs) && lockoutMs > 0 ? lockoutMs : 15 * 60 * 1000;
  const effectiveMaxAttempts =
    Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 5;
  const effectiveMaxKeys =
    Number.isInteger(maxKeys) && maxKeys > 0 ? maxKeys : 5000;

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of attempts.entries()) {
      const expiry =
        entry.lockedUntil > entry.resetAt ? entry.lockedUntil : entry.resetAt;
      if (expiry <= now) {
        attempts.delete(k);
      }
    }
  }, effectiveWindowMs);
  if (typeof cleanupInterval.unref === "function") {
    cleanupInterval.unref();
  }

  function hashEmail(normalizedEmail) {
    return crypto
      .createHash("sha256")
      .update(String(normalizedEmail || "").trim().toLowerCase(), "utf8")
      .digest("hex");
  }

  function check(normalizedEmail) {
    if (isRateLimitDisabled()) {
      return { locked: false, retryAfterSeconds: 0 };
    }
    const key = hashEmail(normalizedEmail);
    const entry = attempts.get(key);
    if (!entry) return { locked: false, retryAfterSeconds: 0 };

    const now = Date.now();
    if (entry.lockedUntil > now) {
      return {
        locked: true,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((entry.lockedUntil - now) / 1000)
        ),
      };
    }

    const expiry =
      entry.lockedUntil > entry.resetAt ? entry.lockedUntil : entry.resetAt;
    if (expiry <= now) {
      attempts.delete(key);
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  function recordFailure(normalizedEmail, req) {
    if (isRateLimitDisabled()) {
      return { locked: false, retryAfterSeconds: 0, count: 0 };
    }
    const key = hashEmail(normalizedEmail);
    const now = Date.now();
    let entry = attempts.get(key);
    if (!entry || (entry.resetAt <= now && entry.lockedUntil <= now)) {
      evictExpiredOrOldest(attempts, now, effectiveMaxKeys);
      entry = { count: 0, resetAt: now + effectiveWindowMs, lockedUntil: 0 };
      attempts.set(key, entry);
    }

    entry.count += 1;
    let justLocked = false;
    if (entry.count >= effectiveMaxAttempts && entry.lockedUntil <= now) {
      entry.lockedUntil = now + effectiveLockoutMs;
      justLocked = true;
    }

    const locked = entry.lockedUntil > now;
    const retryAfterSeconds = locked
      ? Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000))
      : 0;

    if (justLocked && typeof onLockout === "function") {
      try {
        Promise.resolve(
          onLockout(req, {
            emailHashPrefix: key.slice(0, 12),
            count: entry.count,
            maxAttempts: effectiveMaxAttempts,
            retryAfterSeconds,
          })
        ).catch(() => {});
      } catch {
        // Non-blocking
      }
    }

    return { locked, retryAfterSeconds, count: entry.count };
  }

  function recordSuccess(normalizedEmail) {
    attempts.delete(hashEmail(normalizedEmail));
  }

  function _resetForTests() {
    attempts.clear();
    warnedDisableInProd = false;
  }

  return { check, recordFailure, recordSuccess, _resetForTests };
}

function _resetRateLimiterWarningsForTests() {
  warnedDisableInProd = false;
}

module.exports = {
  createRateLimiter,
  createLoginLockout,
  isRateLimitDisabled,
  _resetRateLimiterWarningsForTests,
};
