require("dotenv").config();
const crypto = require("crypto");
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
  subscribeTelemetry,
  getMetricsSnapshot,
} = require("./services/metrics");

const authMiddleware = require("./middleware/authMiddleware");
const internalAuthMiddleware = require("./middleware/internalAuthMiddleware");
const { createRateLimiter } = require("./middleware/rateLimiter");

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
let lastKnownPythonRssMb = null;

// Trust first proxy (e.g. Render/Nginx) so rate limiters inspect real client IPs
app.set("trust proxy", 1);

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

function signOpsSession(secret, ttlMs = 12 * 60 * 60 * 1000) {
  const exp = Date.now() + ttlMs;
  const sig = crypto
    .createHmac("sha256", secret)
    .update(String(exp))
    .digest("hex");
  return `${exp}.${sig}`;
}

function verifyOpsSession(token, secret) {
  if (!token || !secret) return false;
  const parts = String(token).split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(expStr)
    .digest("hex");
  return timingSafeEqualStr(sig, expectedSig);
}

function hasValidHealthSecret(req) {
  const expected = process.env.HEALTH_READY_SECRET;
  if (!expected) {
    // Fail closed in production; allow unconfigured secret only in local/test runs
    return process.env.NODE_ENV !== "production";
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

function buildOpsLoginHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Campus Copilot — Admin Ops Login</title>
  <style>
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
  <script>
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
  return {
    status: "ok",
    uptimeSec: Math.round(process.uptime()),
    ...getMetricsSnapshot(),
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
  const requestId = req.header("X-Request-Id") || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  res.on("finish", () => {
    const latencyMs = Number(
      (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(1)
    );
    recordHttpStatus(res.statusCode, latencyMs);
    const path = req.originalUrl || req.url;

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      path === "/api/health" &&
      res.statusCode < 400
    ) {
      logger.debug("http_request", {
        requestId,
        method: req.method,
        path,
        statusCode: res.statusCode,
        latencyMs,
      });
      return;
    }

    logger.info("http_request", {
      requestId,
      method: req.method,
      path,
      statusCode: res.statusCode,
      latencyMs,
    });
  });

  next();
});

const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.use(
  cors((req, callback) => {
    const origin = req.header("Origin");
    if (!origin) return callback(null, { origin: true, credentials: true });

    const normalized = origin.replace(/\/+$/, "");
    const host = req.get("host");
    const sameOrigin = host ? `${req.protocol}://${host}` : null;

    if (
      allowedOrigins.includes("*") ||
      allowedOrigins.includes(normalized) ||
      (sameOrigin && normalized === sameOrigin)
    ) {
      return callback(null, { origin: true, credentials: true });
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
    sendCriticalAlert(
      "rate_limit_burst",
      "Auth Rate Limit Burst Detected",
      {
        route: req.originalUrl,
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
    sendCriticalAlert(
      "rate_limit_burst",
      "Chat Rate Limit Burst Detected",
      {
        route: req.originalUrl,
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

async function checkAiAgentReady(timeoutMs = 3000) {
  const start = Date.now();
  const baseUrl = (process.env.AI_AGENT_URL || "").replace(/\/+$/, "");
  if (!baseUrl) {
    return { status: "down", latencyMs: 0, pythonRssMb: null };
  }

  try {
    const resp = await axios.get(`${baseUrl}/health`, { timeout: timeoutMs });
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
  if (!hasValidHealthSecret(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const [postgres, aiAgent] = await Promise.all([
    checkPostgresReady(3000),
    checkAiAgentReady(3000),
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

// Zero-dependency rolling metrics snapshot (protected by HEALTH_READY_SECRET when set)
app.get("/api/metrics", (req, res) => {
  if (!hasValidHealthSecret(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return res.json(buildMetricsPayload());
});

// Live SSE telemetry stream (protected by HEALTH_READY_SECRET when set)
app.get("/api/telemetry/stream", (req, res) => {
  if (!hasValidHealthSecret(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  const sendSse = (eventName, data) => {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  sendSse("snapshot", buildMetricsPayload());

  const unsubscribe = subscribeTelemetry((entry) => {
    sendSse("telemetry_event", entry);
  });

  const heartbeat = setInterval(() => {
    sendSse("snapshot", buildMetricsPayload());
  }, 3000);
  if (typeof heartbeat.unref === "function") {
    heartbeat.unref();
  }

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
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

app.post("/ops/logout", (_req, res) => {
  res.clearCookie("ops_session", { path: "/" });
  return res.json({ status: "ok" });
});

// Live Ops Telemetry Dashboard (protected by HEALTH_READY_SECRET cookie or header)
app.get("/ops", (req, res) => {
  if (!hasValidHealthSecret(req)) {
    return res.status(401).send(buildOpsLoginHtml());
  }
  return res.sendFile(path.join(__dirname, "views", "ops.html"));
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
    return res.status(403).json({ error: "Not allowed by CORS." });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "Invalid JSON payload." });
  }

  logger.error("express_unhandled_error", {
    requestId: req.requestId,
    route: req.originalUrl,
    errorType: err?.name || "Error",
    message: err?.message || "Unknown error",
    stack: err?.stack,
  });

  sendCriticalAlert(
    "express_unhandled_error",
    "Unhandled Backend Exception",
    {
      requestId: req.requestId,
      route: req.originalUrl,
      errorType: err?.name || "Error",
      message: err?.message || "Unknown error",
    },
    {
      severity: "CRITICAL",
      remediable: true,
      runbookHint:
        "Reproduce route error using requestId and fix handler before opening PR.",
    }
  ).catch(() => {});

  return res.status(500).json({ error: "Internal server error." });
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

  startResourceWatchdog();

  function shutdown(signal) {
    logger.info("backend_shutdown_initiated", { signal });
    const forceTimer = setTimeout(() => {
      logger.warn("backend_shutdown_forced");
      process.exit(1);
    }, 10000);
    if (typeof forceTimer.unref === "function") {
      forceTimer.unref();
    }

    server.close(() => {
      Promise.resolve(pool.end())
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
    const stack = reason instanceof Error ? reason.stack : undefined;
    logger.error("unhandled_rejection", { message, stack });
    sendCriticalAlert(
      "express_unhandled_error",
      "Unhandled Promise Rejection",
      { errorType: "UnhandledRejection", message },
      { remediable: true, runbookHint: "Inspect unhandled promise rejection in backend logs." }
    ).catch(() => {});
  });

  process.on("uncaughtException", async (err) => {
    logger.fatal("uncaught_exception", {
      errorType: err?.name || "Error",
      message: err?.message || String(err),
      stack: err?.stack,
    });
    await Promise.race([
      sendCriticalAlert(
        "express_unhandled_error",
        "Uncaught Backend Exception",
        {
          errorType: err?.name || "Error",
          message: err?.message || String(err),
        },
        { remediable: true, runbookHint: "Process crashed on uncaughtException; inspect logs." }
      ).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    process.exit(1);
  });
}

module.exports = app;
