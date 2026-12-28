require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const axios = require("axios");

const pool = require("./db");
const logger = require("./utils/logger");
const { getMemoryStats } = require("./utils/memoryMonitor");
const {
  sendCriticalAlert,
  resolveAlert,
  getActiveAlerts,
} = require("./services/notifier");
const {
  recordHttpStatus,
  recordCorsRejection,
  recordSecuritySignal,
  subscribeTelemetry,
  getMetricsSnapshot,
} = require("./services/metrics");

const authMiddleware = require("./middleware/authMiddleware");
const internalAuthMiddleware = require("./middleware/internalAuthMiddleware");
const { createRateLimiter, isRateLimitDisabled } = require("./middleware/rateLimiter");

const authRoutes = require("./routes/auth");
const studentRoutes = require("./routes/students");
const professorRoutes = require("./routes/professors");
const courseRoutes = require("./routes/courses");
const classRoutes = require("./routes/classes");
const recruiterRoutes = require("./routes/recruiters");
const chatRoutes = require("./routes/chat");
const channelRoutes = require("./routes/channels");
const semesterRoutes = require("./routes/semesters");
const placementsRoutes = require("./routes/placements");

const app = express();
app.disable("x-powered-by");
let lastKnownPythonRssMb = null;

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const OPS_HTML_PATH = path.join(__dirname, "views", "ops.html");
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

function resolveRequestId(raw) {
  if (typeof raw === "string" && REQUEST_ID_RE.test(raw)) {
    return raw;
  }
  return crypto.randomUUID();
}

function getSafeLogPath(req) {
  return String(req.originalUrl || req.url || "").split("?")[0];
}

function writeStderrStack(event, requestId, stack) {
  if (!stack) return;
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "ERROR",
    service: logger.SERVICE_NAME,
    event: `${event}_stack`,
    requestId,
    stack: logger.redactAndTruncateString(String(stack)),
  });
  process.stderr.write(`${line}\n`);
}

function buildOpsHtmlCsp(filePath) {
  try {
    const html = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
    const hashTags = (tag) => {
      const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi");
      const hashes = [];
      let match;
      while ((match = regex.exec(html)) !== null) {
        const digest = crypto
          .createHash("sha256")
          .update(match[1], "utf8")
          .digest("base64");
        hashes.push(`'sha256-${digest}'`);
      }
      return hashes;
    };
    const scriptHashes = hashTags("script");
    const styleHashes = hashTags("style");
    const scriptSrc = scriptHashes.length > 0 ? scriptHashes.join(" ") : "'none'";
    const styleSrc = styleHashes.length > 0 ? styleHashes.join(" ") : "'none'";
    return [
      "default-src 'none'",
      `script-src ${scriptSrc}`,
      `style-src ${styleSrc}`,
      "connect-src 'self'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; ");
  } catch {
    return API_CSP;
  }
}

const OPS_DASHBOARD_CSP = buildOpsHtmlCsp(OPS_HTML_PATH);

// Trust configured proxy hops (default 1 for Render/Nginx) so rate limiters inspect real client IPs
function resolveTrustProxyHops() {
  const raw = process.env.TRUST_PROXY_HOPS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 10) {
      return parsed;
    }
  }
  return 1;
}
app.set("trust proxy", resolveTrustProxyHops());

function timingSafeEqualStr(aStr, bStr) {
  const a = Buffer.from(String(aStr || ""), "utf8");
  const b = Buffer.from(String(bStr || ""), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const header = req.header("Cookie") || "";
  const cookies = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

const MAX_REVOKED_OPS_JTIS = 5000;
const revokedOpsJtis = new Map();

function pruneRevokedOpsJtis(now = Date.now()) {
  for (const [jti, exp] of revokedOpsJtis.entries()) {
    if (exp <= now) {
      revokedOpsJtis.delete(jti);
    }
  }
  while (revokedOpsJtis.size > MAX_REVOKED_OPS_JTIS) {
    const oldest = revokedOpsJtis.keys().next().value;
    if (oldest === undefined) break;
    revokedOpsJtis.delete(oldest);
  }
}

function signOpsSession(secret, ttlMs = 12 * 60 * 60 * 1000) {
  const exp = Date.now() + ttlMs;
  const jti = crypto.randomBytes(16).toString("hex");
  const payload = `${exp}.${jti}`;
  const sig = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");
  return `${payload}.${sig}`;
}

function parseVerifiedOpsSession(token, secret) {
  if (!token || !secret) return null;
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  const [expStr, jti, sig] = parts;
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{32}$/.test(jti)) return null;
  const exp = Number(expStr);
  const now = Date.now();
  if (!Number.isFinite(exp) || exp <= now) return null;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${expStr}.${jti}`)
    .digest("hex");
  if (!timingSafeEqualStr(sig, expectedSig)) return null;
  pruneRevokedOpsJtis(now);
  if (revokedOpsJtis.has(jti)) return null;
  return { exp, jti };
}

function verifyOpsSession(token, secret) {
  return parseVerifiedOpsSession(token, secret) !== null;
}

function revokeOpsSession(token, secret) {
  const parsed = parseVerifiedOpsSession(token, secret);
  if (!parsed) return false;
  pruneRevokedOpsJtis();
  revokedOpsJtis.set(parsed.jti, parsed.exp);
  return true;
}

const HEALTH_AUTH_MAX_KEYS = 5000;
const healthAuthFailures = new Map();
const healthAuthWindowMinutes = Number(process.env.RATE_LIMIT_WINDOW_MINUTES) || 15;
const healthAuthWindowMs = healthAuthWindowMinutes * 60 * 1000;

const healthAuthCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of healthAuthFailures.entries()) {
    if (entry.resetAt <= now) {
      healthAuthFailures.delete(key);
    }
  }
}, healthAuthWindowMs);
if (typeof healthAuthCleanupInterval.unref === "function") {
  healthAuthCleanupInterval.unref();
}

function getHealthAuthMaxFailures() {
  const parsed = Number(process.env.HEALTH_AUTH_RATE_LIMIT_MAX);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
}

function getHealthAuthFailureKey(req) {
  return String(req.ip || req.socket?.remoteAddress || "unknown");
}

function isHealthAuthBlocked(req) {
  if (isRateLimitDisabled()) {
    return { blocked: false, resetSeconds: 0 };
  }
  const key = getHealthAuthFailureKey(req);
  const entry = healthAuthFailures.get(key);
  if (!entry) return { blocked: false, resetSeconds: 0 };
  const now = Date.now();
  if (entry.resetAt <= now) {
    healthAuthFailures.delete(key);
    return { blocked: false, resetSeconds: 0 };
  }
  const maxFailures = getHealthAuthMaxFailures();
  if (entry.count >= maxFailures) {
    return {
      blocked: true,
      resetSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { blocked: false, resetSeconds: 0 };
}

function recordHealthAuthFailure(req) {
  if (isRateLimitDisabled()) return;
  const key = getHealthAuthFailureKey(req);
  const now = Date.now();
  let entry = healthAuthFailures.get(key);
  if (!entry || entry.resetAt <= now) {
    if (healthAuthFailures.size >= HEALTH_AUTH_MAX_KEYS) {
      const oldestKey = healthAuthFailures.keys().next().value;
      if (oldestKey !== undefined) {
        healthAuthFailures.delete(oldestKey);
      }
    }
    entry = { count: 0, resetAt: now + healthAuthWindowMs };
    healthAuthFailures.set(key, entry);
  }
  entry.count += 1;
  const maxFailures = getHealthAuthMaxFailures();
  if (entry.count === maxFailures) {
    sendCriticalAlert(
      "health_auth_rate_limit",
      "Ops Health Secret Brute-Force Blocked",
      {
        route: getSafeLogPath(req),
        count: entry.count,
        max: maxFailures,
        requestId: req.requestId,
      },
      {
        severity: "WARNING",
        remediable: false,
        runbookHint: "Inspect client IP for repeated invalid X-Health-Secret attempts.",
      }
    ).catch(() => {});
  }
}

function hasValidHealthSecret(req) {
  const expected = process.env.HEALTH_READY_SECRET;
  if (!expected) {
    // Fail closed in all non-test environments
    return process.env.NODE_ENV === "test";
  }

  const headerSecret = req.header("X-Health-Secret");
  if (headerSecret && timingSafeEqualStr(headerSecret, expected)) {
    return true;
  }

  const cookies = parseCookies(req);
  if (cookies.ops_session && verifyOpsSession(cookies.ops_session, expected)) {
    return true;
  }

  return false;
}

function authorizeHealthRequest(req, res) {
  const expected = process.env.HEALTH_READY_SECRET;
  if (!expected) {
    return hasValidHealthSecret(req);
  }

  const headerSecret = req.header("X-Health-Secret");
  if (headerSecret !== undefined && headerSecret !== "") {
    const blockState = isHealthAuthBlocked(req);
    if (blockState.blocked) {
      res.setHeader("Retry-After", String(blockState.resetSeconds));
      res.status(429).json({
        error: "Too many invalid health secret attempts. Please try again later.",
      });
      return null;
    }

    if (timingSafeEqualStr(headerSecret, expected)) {
      return true;
    }

    recordHealthAuthFailure(req);
    return false;
  }

  return hasValidHealthSecret(req);
}

function buildOpsLoginHtml(nonce) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Campus Copilot — Admin Ops Login</title>
  <style nonce="${nonce}">
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b1020; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; }
    .card { width: 100%; max-width: 360px; background: #121a30; border: 1px solid #24304d; border-radius: 10px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 16px; font-size: 13px; color: #94a3b8; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 6px; border: 1px solid #334155; background: #0b1020; color: #f8fafc; font-size: 14px; margin-bottom: 12px; }
    button { width: 100%; padding: 10px; border: 0; border-radius: 6px; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; font-size: 14px; }
    button:hover { background: #2563eb; }
    .err { color: #f87171; font-size: 12px; margin-top: 10px; min-height: 16px; }
  </style>
</head>
<body>
  <form class="card" id="ops-login-form">
    <h1>Admin Ops Console</h1>
    <p>Enter your admin secret to access logs, metrics, and readiness.</p>
    <input type="password" id="secret" placeholder="HEALTH_READY_SECRET" autocomplete="current-password" required />
    <button type="submit">Sign In</button>
    <div class="err" id="err"></div>
  </form>
  <script nonce="${nonce}">
    document.getElementById("ops-login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("err");
      errEl.textContent = "";
      const secret = document.getElementById("secret").value;
      try {
        const res = await fetch("/ops/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          errEl.textContent = data.error || "Invalid admin secret.";
          return;
        }
        window.location.reload();
      } catch {
        errEl.textContent = "Network error.";
      }
    });
  </script>
</body>
</html>`;
}

function buildMetricsPayload() {
  const snapshot = getMetricsSnapshot();
  const chatUsage =
    typeof chatRoutes.getDailyUsageSnapshot === "function"
      ? chatRoutes.getDailyUsageSnapshot()
      : null;
  if (chatUsage && snapshot.dailyAiUsage && chatUsage.date === snapshot.dailyAiUsage.date) {
    snapshot.dailyAiUsage.requests = chatUsage.count;
  }
  return {
    status: "ok",
    uptimeSec: Math.round(process.uptime()),
    ...snapshot,
    circuitBreaker: chatRoutes.getCircuitBreakerState(),
    memory: getMemoryStats(),
    pool: {
      totalCount: pool.totalCount ?? 0,
      idleCount: pool.idleCount ?? 0,
      waitingCount: pool.waitingCount ?? 0,
    },
    activeAlerts: getActiveAlerts(),
  };
}

// Request ID + structured request logging middleware
app.use((req, res, next) => {
  const startNs = process.hrtime.bigint();
  const requestId = resolveRequestId(req.header("X-Request-Id"));
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  res.on("finish", () => {
    const latencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(1)
    );
    recordHttpStatus(res.statusCode, latencyMs);
    const safePath = getSafeLogPath(req);

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      safePath === "/api/health" &&
      res.statusCode < 400
    ) {
      logger.debug("http_request", {
        requestId,
        method: req.method,
        path: safePath,
        statusCode: res.statusCode,
        latencyMs,
      });
      return;
    }

    logger.info("http_request", {
      requestId,
      method: req.method,
      path: safePath,
      statusCode: res.statusCode,
      latencyMs,
    });
  });

  next();
});

// HTTP security headers middleware (no external dependencies)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (process.env.NODE_ENV === "production" || req.secure) {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  res.setHeader("Content-Security-Policy", API_CSP);
  next();
});

function parseOriginList(raw) {
  const origins = [];
  let hadWildcard = false;
  if (typeof raw !== "string" || raw.trim() === "") {
    return { origins, hadWildcard };
  }
  for (const part of raw.split(",")) {
    const normalized = part.trim().replace(/\/+$/, "");
    if (!normalized) continue;
    if (normalized === "*" || normalized.includes("*")) {
      hadWildcard = true;
      continue;
    }
    origins.push(normalized);
  }
  return { origins, hadWildcard };
}

let lastWarnedFrontendUrl = null;
let lastWarnedMissingProdOrigin = false;

function getAllowedCorsOrigins() {
  const rawFrontend = process.env.FRONTEND_URL;
  const isProd = process.env.NODE_ENV === "production";
  const parsedFrontend = parseOriginList(rawFrontend);

  if (parsedFrontend.hadWildcard && lastWarnedFrontendUrl !== rawFrontend) {
    lastWarnedFrontendUrl = rawFrontend;
    logger.error("cors_wildcard_forbidden", {
      message: "FRONTEND_URL contains wildcard '*' which is forbidden with credentials: true.",
    });
  }

  let origins = parsedFrontend.origins;
  if (origins.length === 0 && !parsedFrontend.hadWildcard) {
    if (!rawFrontend || rawFrontend.trim() === "") {
      if (isProd) {
        if (!lastWarnedMissingProdOrigin) {
          lastWarnedMissingProdOrigin = true;
          logger.error("cors_frontend_url_missing_in_production", {
            message: "FRONTEND_URL is unset in production; cross-origin requests will be rejected.",
          });
        }
      } else {
        origins = ["http://localhost:3000"];
      }
    }
  }

  const parsedPublic = parseOriginList(process.env.PUBLIC_BASE_URL);
  return {
    allowedSet: new Set([...origins, ...parsedPublic.origins]),
    isProd,
  };
}

function isLoopbackSameOrigin(req, normalizedOrigin) {
  const host = req.get("host");
  if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
    return false;
  }
  return normalizedOrigin === `${req.protocol}://${host}`;
}

// Validate CORS configuration at startup
getAllowedCorsOrigins();

app.use(
  cors((req, callback) => {
    const origin = req.header("Origin");
    if (!origin) return callback(null, { origin: false });

    const normalized = origin.trim().replace(/\/+$/, "");
    const { allowedSet, isProd } = getAllowedCorsOrigins();

    if (
      allowedSet.has(normalized) ||
      (!isProd && isLoopbackSameOrigin(req, normalized))
    ) {
      return callback(null, {
        origin: true,
        credentials: true,
        exposedHeaders: ["X-Request-Id"],
      });
    }
    return callback(new Error("Not allowed by CORS"));
  })
);
app.use(express.json());

const windowMinutes = Number(process.env.RATE_LIMIT_WINDOW_MINUTES) || 15;
const windowMs = windowMinutes * 60 * 1000;

const authLimiter = createRateLimiter({
  windowMs,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX) || 20,
  message: "Too many authentication attempts. Please try again later.",
  onLimitReached: (req, _key, info) => {
    recordSecuritySignal("rateLimitBurst");
    sendCriticalAlert(
      "rate_limit_burst_auth",
      "Auth Rate Limit Burst Detected",
      {
        route: getSafeLogPath(req),
        count: info.count,
        max: info.max,
        requestId: req.requestId,
      },
      {
        severity: "WARNING",
        remediable: false,
        runbookHint: "Inspect client IP activity for brute-force login attempts.",
      }
    ).catch(() => {});
  },
});

const chatLimiter = createRateLimiter({
  windowMs,
  max: Number(process.env.CHAT_RATE_LIMIT_MAX) || 30,
  message: "Chat rate limit exceeded. Please wait before sending more messages.",
  keyGenerator: (req) => `${req.ip}:${req.user?.userId || "anon"}`,
  onLimitReached: (req, _key, info) => {
    recordSecuritySignal("rateLimitBurst");
    sendCriticalAlert(
      "rate_limit_burst_chat",
      "Chat Rate Limit Burst Detected",
      {
        route: getSafeLogPath(req),
        count: info.count,
        max: info.max,
        requestId: req.requestId,
      },
      {
        severity: "WARNING",
        remediable: false,
        runbookHint: "Inspect user/IP chat request rate.",
      }
    ).catch(() => {});
  },
});

async function checkPostgresReady(timeoutMs = 3000) {
  const start = Date.now();
  let timerId;
  try {
    await Promise.race([
      pool.query("SELECT 1"),
      new Promise((_, reject) => {
        timerId = setTimeout(
          () => reject(new Error("PostgreSQL readiness timeout")),
          timeoutMs
        );
      }),
    ]);
    return { status: "up", latencyMs: Date.now() - start };
  } catch {
    return { status: "down", latencyMs: Date.now() - start };
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

async function checkAiAgentReady(timeoutMs = 3000, requestId) {
  const start = Date.now();
  const baseUrl = (process.env.AI_AGENT_URL || "").replace(/\/+$/, "");
  if (!baseUrl) {
    return { status: "down", latencyMs: 0, pythonRssMb: null };
  }

  try {
    const resp = await axios.get(`${baseUrl}/health`, {
      headers: requestId ? { "X-Request-Id": requestId } : undefined,
      timeout: timeoutMs,
    });
    const pythonRssMb = resp.data?.python_rss_mb ?? null;
    if (typeof pythonRssMb === "number") {
      lastKnownPythonRssMb = pythonRssMb;
    }
    const isUp = resp.status === 200 && resp.data?.cloud_ready === true;
    return {
      status: isUp ? "up" : "down",
      latencyMs: Date.now() - start,
      pythonRssMb,
    };
  } catch {
    return { status: "down", latencyMs: Date.now() - start, pythonRssMb: null };
  }
}

app.get("/", (req, res) => res.send("✅ Backend API is live and responding!"));

// Shallow liveness probe (strictly DB-free and LLM-free so Neon stays asleep when idle)
app.get("/api/health", (req, res) => res.json({ status: "ok" }));

// Deep readiness probe (on-demand / pre-interview checks)
app.get("/api/health/ready", async (req, res) => {
  const authResult = authorizeHealthRequest(req, res);
  if (authResult === null) return;
  if (!authResult) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const [postgres, aiAgent] = await Promise.all([
    checkPostgresReady(3000),
    checkAiAgentReady(3000, req.requestId),
  ]);

  const memory = getMemoryStats();
  const ready = postgres.status === "up" && aiAgent.status === "up";

  const payload = {
    status: ready ? "ready" : "unhealthy",
    uptimeSec: Math.round(process.uptime()),
    checks: {
      postgres,
      aiAgent,
    },
    pool: {
      totalCount: pool.totalCount ?? 0,
      idleCount: pool.idleCount ?? 0,
      waitingCount: pool.waitingCount ?? 0,
    },
    memory,
  };

  if (!ready) {
    sendCriticalAlert(
      "readiness_check_failed",
      "Readiness Check Failed",
      {
        postgres: postgres.status,
        aiAgent: aiAgent.status,
        requestId: req.requestId,
      },
      {
        severity: "CRITICAL",
        remediable: false,
        runbookHint: "Check Neon PostgreSQL and FastAPI /health status.",
      }
    ).catch(() => {});
    return res.status(503).json(payload);
  }

  resolveAlert("readiness_check_failed", "Readiness Check Recovered", {
    requestId: req.requestId,
  }).catch(() => {});
  return res.status(200).json(payload);
});

// Zero-dependency rolling metrics snapshot (protected by HEALTH_READY_SECRET)
app.get("/api/metrics", (req, res) => {
  const authResult = authorizeHealthRequest(req, res);
  if (authResult === null) return;
  if (!authResult) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return res.json(buildMetricsPayload());
});

// Bounded shared SSE broadcaster (single snapshot timer + single telemetry listener)
const activeSseClients = new Set();
let sharedSseHeartbeat = null;
let sharedTelemetryUnsubscribe = null;

function getMaxSseClients() {
  const parsed = Number(process.env.OPS_SSE_MAX_CLIENTS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 10;
}

function removeSseClient(res, { destroy = false } = {}) {
  if (!activeSseClients.delete(res)) return;
  if (activeSseClients.size === 0) {
    if (sharedSseHeartbeat) {
      clearInterval(sharedSseHeartbeat);
      sharedSseHeartbeat = null;
    }
    if (sharedTelemetryUnsubscribe) {
      sharedTelemetryUnsubscribe();
      sharedTelemetryUnsubscribe = null;
    }
  }
  if (destroy) {
    try {
      if (!res.writableEnded) res.end();
    } catch {
      // Ignore socket close errors during teardown
    }
    try {
      if (!res.destroyed && typeof res.destroy === "function") res.destroy();
    } catch {
      // Ignore socket destroy errors during teardown
    }
  }
}

function writeSseFrame(res, frame) {
  if (res.writableEnded || res.destroyed) {
    removeSseClient(res, { destroy: true });
    return false;
  }
  try {
    res.write(frame);
    return true;
  } catch {
    removeSseClient(res, { destroy: true });
    return false;
  }
}

function broadcastSse(eventName, data) {
  if (activeSseClients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const clientRes of Array.from(activeSseClients)) {
    writeSseFrame(clientRes, frame);
  }
}

function ensureSharedSseFeed() {
  if (!sharedTelemetryUnsubscribe) {
    sharedTelemetryUnsubscribe = subscribeTelemetry((entry) => {
      broadcastSse("telemetry_event", entry);
    });
  }
  if (!sharedSseHeartbeat) {
    sharedSseHeartbeat = setInterval(() => {
      broadcastSse("snapshot", buildMetricsPayload());
    }, 3000);
    if (typeof sharedSseHeartbeat.unref === "function") {
      sharedSseHeartbeat.unref();
    }
  }
}

function closeAllSseClients() {
  for (const clientRes of Array.from(activeSseClients)) {
    removeSseClient(clientRes, { destroy: true });
  }
}

// Live SSE telemetry stream (protected by HEALTH_READY_SECRET)
app.get("/api/telemetry/stream", (req, res) => {
  const authResult = authorizeHealthRequest(req, res);
  if (authResult === null) return;
  if (!authResult) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (activeSseClients.size >= getMaxSseClients()) {
    return res.status(503).json({ error: "Too many active telemetry streams." });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  activeSseClients.add(res);
  const initialFrame = `event: snapshot\ndata: ${JSON.stringify(buildMetricsPayload())}\n\n`;
  if (!writeSseFrame(res, initialFrame)) {
    return;
  }
  ensureSharedSseFeed();

  const onClose = () => removeSseClient(res);
  req.on("close", onClose);
  res.on("close", onClose);
  res.on("error", () => removeSseClient(res, { destroy: true }));
});

// Admin login/logout for /ops (sets HttpOnly signed session cookie)
app.post("/ops/login", authLimiter, (req, res) => {
  const expected = process.env.HEALTH_READY_SECRET;
  if (!expected) {
    return res.status(503).json({
      error: "Admin ops login is disabled until HEALTH_READY_SECRET is configured.",
    });
  }

  const provided = String(req.body?.secret || "");
  if (!timingSafeEqualStr(provided, expected)) {
    logger.warn("ops_login_failed", { requestId: req.requestId });
    return res.status(401).json({ error: "Invalid admin secret." });
  }

  const token = signOpsSession(expected);
  const isHttps =
    req.secure ||
    req.header("X-Forwarded-Proto") === "https" ||
    process.env.NODE_ENV === "production";
  res.cookie("ops_session", token, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttps,
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });
  logger.info("ops_login_success", { requestId: req.requestId });
  return res.json({ status: "ok" });
});

app.post("/ops/logout", (req, res) => {
  const expected = process.env.HEALTH_READY_SECRET;
  const cookies = parseCookies(req);
  if (expected && cookies.ops_session) {
    revokeOpsSession(cookies.ops_session, expected);
  }
  res.clearCookie("ops_session", { path: "/" });
  return res.json({ status: "ok" });
});

// Live Ops Telemetry Dashboard (protected by HEALTH_READY_SECRET cookie or header)
app.get("/ops", (req, res) => {
  const authResult = authorizeHealthRequest(req, res);
  if (authResult === null) return;
  if (!authResult) {
    const nonce = crypto.randomBytes(16).toString("base64");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "img-src 'self' data:",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join("; ")
    );
    return res.status(401).send(buildOpsLoginHtml(nonce));
  }
  res.setHeader("Content-Security-Policy", OPS_DASHBOARD_CSP);
  return res.sendFile(OPS_HTML_PATH);
});

app.use("/api/auth", authLimiter, authRoutes);

app.use("/api/chat", authMiddleware, chatLimiter, chatRoutes);

app.use("/api/channels", channelRoutes);

app.use("/api/students", internalAuthMiddleware, studentRoutes);
app.use("/api/professors", internalAuthMiddleware, professorRoutes);
app.use("/api/courses", internalAuthMiddleware, courseRoutes);
app.use("/api/classes", internalAuthMiddleware, classRoutes);
app.use("/api/recruiters", internalAuthMiddleware, recruiterRoutes);
app.use("/api/semesters", internalAuthMiddleware, semesterRoutes);
app.use("/api/placements", internalAuthMiddleware, placementsRoutes);

// Global Express JSON error handler
app.use((err, req, res, _next) => {
  if (err && err.message === "Not allowed by CORS") {
    recordCorsRejection();
    return res.status(403).json({ error: "Not allowed by CORS." });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "Invalid JSON payload." });
  }

  const safeRoute = getSafeLogPath(req);
  logger.error("express_unhandled_error", {
    requestId: req.requestId,
    route: safeRoute,
    errorType: err?.name || "Error",
    message: err?.message || "Unknown error",
  });
  writeStderrStack("express_unhandled_error", req.requestId, err?.stack);

  sendCriticalAlert(
    "express_route_error",
    "Unhandled Backend Exception",
    {
      requestId: req.requestId,
      route: safeRoute,
      errorType: err?.name || "Error",
      errorCode: err?.code || "INTERNAL_ERROR",
    },
    {
      severity: "CRITICAL",
      remediable: true,
      runbookHint:
        "Reproduce route error using requestId and fix handler before opening PR.",
    }
  ).catch(() => {});

  return res.status(500).json({
    error: "Internal server error.",
    requestId: req.requestId,
  });
});

function startResourceWatchdog() {
  const parsedWarn = Number(process.env.MEMORY_WARN_MB);
  const warnThresholdMb =
    Number.isFinite(parsedWarn) && parsedWarn > 0 ? parsedWarn : 400;

  const timer = setInterval(() => {
    const mem = getMemoryStats();
    const effectiveUsedMb =
      mem.containerUsedMb ??
      Number(((mem.nodeRssMb || 0) + (lastKnownPythonRssMb || 0)).toFixed(1));

    if (effectiveUsedMb >= warnThresholdMb) {
      sendCriticalAlert(
        "high_memory_usage",
        "High Container Memory Usage",
        {
          effectiveUsedMb,
          warnThresholdMb,
          ...mem,
          lastKnownPythonRssMb,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Inspect memory usage against Render 512 MB container limit.",
        }
      ).catch(() => {});
    } else {
      resolveAlert("high_memory_usage", "Container Memory Usage Normal", {
        effectiveUsedMb,
        warnThresholdMb,
      }).catch(() => {});
    }

    const waitingCount = pool.waitingCount ?? 0;
    if (waitingCount > 0) {
      sendCriticalAlert(
        "postgres_pool_waiting",
        "PostgreSQL Pool Requests Queued",
        {
          waitingCount,
          totalCount: pool.totalCount ?? 0,
          idleCount: pool.idleCount ?? 0,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Check for slow Neon queries or un-released pool connections.",
        }
      ).catch(() => {});
    } else {
      resolveAlert("postgres_pool_waiting", "PostgreSQL Pool Queue Cleared", {
        waitingCount: 0,
      }).catch(() => {});
    }
  }, 60000);

  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3001;
  const server = app.listen(PORT, () => {
    logger.info("backend_started", { port: Number(PORT) || PORT });
  });

  const watchdogTimer = startResourceWatchdog();
  let isShuttingDown = false;

  function shutdown(signal) {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    clearInterval(watchdogTimer);
    closeAllSseClients();
    logger.info("backend_shutdown_initiated", { signal });
    const forceTimer = setTimeout(() => {
      logger.warn("backend_shutdown_forced");
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      process.exit(1);
    }, 10000);
    if (typeof forceTimer.unref === "function") {
      forceTimer.unref();
    }

    server.close(() => {
      const drain =
        typeof channelRoutes.drainQueue === "function"
          ? channelRoutes.drainQueue(5000)
          : Promise.resolve();
      Promise.resolve(drain)
        .catch((err) => {
          logger.warn("channel_queue_drain_error", { message: err.message });
        })
        .then(() => pool.end())
        .catch((err) => {
          logger.warn("postgres_pool_end_error", { message: err.message });
        })
        .finally(() => {
          process.exit(0);
        });
    });

    if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    const errorType = reason instanceof Error ? reason.name : typeof reason;
    const errorCode = reason instanceof Error && reason.code ? reason.code : "UNHANDLED_REJECTION";
    const stack = reason instanceof Error ? reason.stack : undefined;
    logger.error("unhandled_rejection", { message });
    writeStderrStack("unhandled_rejection", undefined, stack);
    sendCriticalAlert(
      "express_unhandled_rejection",
      "Unhandled Promise Rejection",
      { errorType, errorCode },
      { remediable: true, runbookHint: "Inspect unhandled promise rejection in backend logs." }
    ).catch(() => {});
  });

  process.on("uncaughtException", async (err) => {
    logger.fatal("uncaught_exception", {
      errorType: err?.name || "Error",
      message: err?.message || String(err),
    });
    writeStderrStack("uncaught_exception", undefined, err?.stack);
    await Promise.race([
      sendCriticalAlert(
        "express_uncaught_exception",
        "Uncaught Backend Exception",
        {
          errorType: err?.name || "Error",
          errorCode: err?.code || "UNCAUGHT_EXCEPTION",
        },
        { remediable: true, runbookHint: "Process crashed on uncaughtException; inspect logs." }
      ).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    process.exit(1);
  });
}

app.closeAllSseClients = closeAllSseClients;
app.getActiveSseClientCount = () => activeSseClients.size;
app._resetOpsSessionsForTests = () => revokedOpsJtis.clear();
app.resolveTrustProxyHops = resolveTrustProxyHops;

module.exports = app;
