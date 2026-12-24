const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const axios = require("axios");
const express = require("express");

const notifier = require("../services/notifier");
const metrics = require("../services/metrics");
const { createRateLimiter } = require("../middleware/rateLimiter");
const pool = require("../db");
const chatRouter = require("../routes/chat");
const { getMemoryStats } = require("../utils/memoryMonitor");
const app = require("../index");

function startTestServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function httpRequest(url, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, headers: res.headers, text, json };
}

test("notifier: AlertEnvelope, formats, cooldown, resolveAlert, and HMAC remediation", async (t) => {
  const origPost = axios.post;
  const origEnv = { ...process.env };

  t.after(() => {
    axios.post = origPost;
    process.env = origEnv;
    notifier._resetStateForTests();
  });

  notifier._resetStateForTests();
  const posts = [];
  axios.post = async (url, data, config) => {
    posts.push({ url, data, config });
    return { status: 200, data: { ok: true } };
  };

  // 1. Safe no-op when webhooks are unset
  delete process.env.ALERT_WEBHOOK_URL;
  delete process.env.REMEDIATION_WEBHOOK_URL;
  const noopRes = await notifier.sendCriticalAlert("test_noop", "Noop Alert", { a: 1 });
  assert.equal(noopRes.sent, true);
  assert.equal(noopRes.envelope.alertKey, "test_noop");
  assert.equal(noopRes.envelope.status, "firing");
  assert.equal(noopRes.envelope.remediable, false);
  assert.ok(noopRes.envelope.incidentId.startsWith("inc_"));
  assert.equal(posts.length, 0);

  // 2. Cooldown blocks duplicate alerts within window & resolveAlert emits matching incidentId
  process.env.ALERT_WEBHOOK_URL = "https://hooks.example.com/human";
  process.env.REMEDIATION_WEBHOOK_URL = "https://hooks.example.com/remediate";
  process.env.REMEDIATION_WEBHOOK_SECRET = "super_secret_key";
  process.env.ALERT_WEBHOOK_FORMAT = "slack";

  const dup = await notifier.sendCriticalAlert("test_noop", "Noop Alert", { a: 2 }, { cooldownMs: 60000 });
  assert.equal(dup.sent, false);
  assert.equal(dup.suppressed, true);
  assert.equal(dup.suppressedCount, 1);

  const resolved = await notifier.resolveAlert("test_noop", "Noop Resolved", { ok: true });
  assert.equal(resolved.sent, true);
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.envelope.incidentId, noopRes.envelope.incidentId);
  assert.equal(resolved.envelope.status, "resolved");
  // Non-remediable -> only human webhook called, not remediation webhook
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://hooks.example.com/human");
  assert.ok(typeof posts[0].data.text === "string" && posts[0].data.text.includes("RESOLVED"));

  // Resolving an inactive alert is a no-op
  const inactiveResolve = await notifier.resolveAlert("never_fired", "Nope");
  assert.equal(inactiveResolve.sent, false);
  assert.equal(inactiveResolve.resolved, false);

  // 3. Remediable alert sends to both human & remediation webhooks with valid HMAC-SHA256
  posts.length = 0;
  const remRes = await notifier.sendCriticalAlert(
    "express_unhandled_error",
    "Unhandled Backend Exception",
    { requestId: "req_123", route: "/api/chat" },
    { remediable: true, severity: "CRITICAL", runbookHint: "Check logs" }
  );
  assert.equal(remRes.sent, true);
  assert.equal(posts.length, 2);

  const remPost = posts.find((p) => p.url === "https://hooks.example.com/remediate");
  assert.ok(remPost);
  const tsHeader = remPost.config.headers["X-Incident-Timestamp"];
  assert.ok(tsHeader);
  const expectedSig =
    "sha256=" +
    crypto
      .createHmac("sha256", "super_secret_key")
      .update(`${tsHeader}.${remPost.data}`)
      .digest("hex");
  assert.equal(remPost.config.headers["X-Incident-Signature"], expectedSig);

  // 4. Verify ALERT_WEBHOOK_FORMAT variants (including Teams AdaptiveCard & Discord 1950 truncation)
  const envSample = remRes.envelope;
  assert.ok(notifier.formatHumanWebhookPayload(envSample, "slack").text);
  const teamsPayload = notifier.formatHumanWebhookPayload(envSample, "teams");
  assert.equal(teamsPayload.type, "message");
  assert.equal(teamsPayload.attachments[0].content.type, "AdaptiveCard");

  const longEnv = { ...envSample, context: { big: "x".repeat(2500) } };
  const discordPayload = notifier.formatHumanWebhookPayload(longEnv, "discord");
  assert.ok(discordPayload.content.length <= 1950);
  assert.ok(discordPayload.content.endsWith("..."));
  assert.deepEqual(notifier.formatHumanWebhookPayload(envSample, "generic"), envSample);

  // 5. Verify REMEDIATION_MAX_PER_HOUR blast-radius cap
  process.env.REMEDIATION_MAX_PER_HOUR = "1"; // already sent 1 above
  posts.length = 0;
  await notifier.sendCriticalAlert("rem_cap_test_2", "Second Bug", {}, { remediable: true });
  // Human webhook still receives it, remediation webhook is capped
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/remediate").length, 0);
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/human").length, 1);
});

test("rateLimiter: fires onLimitReached on 429 without breaking response", async (t) => {
  let callbackCalled = 0;
  let capturedInfo = null;

  const testApp = express();
  const limiter = createRateLimiter({
    windowMs: 60000,
    max: 2,
    message: "Slow down",
    onLimitReached: (_req, _key, info) => {
      callbackCalled += 1;
      capturedInfo = info;
    },
  });
  testApp.get("/ping", limiter, (_req, res) => res.json({ ok: true }));

  const { server, baseUrl } = await startTestServer(testApp);
  t.after(() => server.close());

  const r1 = await httpRequest(`${baseUrl}/ping`);
  const r2 = await httpRequest(`${baseUrl}/ping`);
  const r3 = await httpRequest(`${baseUrl}/ping`);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.json.error, "Slow down");
  assert.equal(callbackCalled, 1);
  assert.equal(capturedInfo.count, 3);
  assert.equal(capturedInfo.max, 2);
});

test("chat.js: DAILY_CHAT_LIMIT (80% warn, 100% 429), ENABLE_RATE_LIMIT=false bypass, metadata.error 502, SEC_ALERT", async (t) => {
  const origPost = axios.post;
  const origEnv = { ...process.env };

  t.after(() => {
    axios.post = origPost;
    process.env = origEnv;
    chatRouter._resetForTests();
    notifier._resetStateForTests();
    metrics._resetMetricsForTests();
  });

  process.env.AI_AGENT_URL = "http://127.0.0.1:8000";
  process.env.DAILY_CHAT_LIMIT = "5"; // 80% = 4
  process.env.ENABLE_RATE_LIMIT = "true";
  process.env.CIRCUIT_BREAKER_THRESHOLD = "2";
  process.env.CIRCUIT_BREAKER_COOLDOWN_MS = "30000";
  delete process.env.ALERT_WEBHOOK_URL;
  delete process.env.REMEDIATION_WEBHOOK_URL;

  chatRouter._resetForTests();
  notifier._resetStateForTests();
  metrics._resetMetricsForTests();

  let agentMode = "ok";
  let agentCalls = 0;
  axios.post = async () => {
    agentCalls += 1;
    if (agentMode === "error") {
      return {
        data: {
          response: "err",
          metadata: { error: true, error_type: "ValueError", tier: "cloud" },
        },
      };
    }
    if (agentMode === "sec_alert") {
      return {
        data: {
          response: "ok",
          metadata: {
            tier: "cloud",
            security_event: "id_mismatch",
            token_usage_estimated: 120,
            estimated_cost_usd: 0.005,
            logic_trace: "Reasoning: [ID Overwritten] -> [Action: Summary Generated]",
          },
        },
      };
    }
    return {
      data: {
        response: "hello",
        metadata: { tier: "cloud", token_usage_estimated: 50, estimated_cost_usd: 0.002 },
      },
    };
  };

  const testApp = express();
  testApp.use(express.json());
  testApp.use((req, _res, next) => {
    req.requestId = "req_test_1";
    req.user = { userId: 1, role: "Student", studentId: 101, name: "Test", email: "t@e.com" };
    next();
  });
  testApp.use("/api/chat", chatRouter);

  const { server, baseUrl } = await startTestServer(testApp);
  t.after(() => server.close());

  // 1..3 ok
  for (let i = 0; i < 3; i++) {
    const r = await httpRequest(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    assert.equal(r.status, 200);
  }

  // 4th hits 80% warning, still 200; also test SEC_ALERT
  agentMode = "sec_alert";
  const r4 = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(r4.status, 200);

  // 5th hits limit (count becomes 5), still 200; test metadata.error -> 502
  agentMode = "error";
  const r5 = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(r5.status, 502);

  // 6th blocked at 100% -> 429
  agentMode = "ok";
  const r6 = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(r6.status, 429);

  // Bypass when ENABLE_RATE_LIMIT=false
  process.env.ENABLE_RATE_LIMIT = "false";
  const rBypass = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(rBypass.status, 200);

  // Circuit breaker opens after 2 consecutive failures and fails fast with 503
  agentMode = "error";
  const cbFail1 = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(cbFail1.status, 502);

  const cbFail2 = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(cbFail2.status, 502);
  const callsBeforeOpen = agentCalls;

  const cbOpen = await httpRequest(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(cbOpen.status, 503);
  assert.equal(agentCalls, callsBeforeOpen);
});

test("app: /api/health (DB-free), /api/health/ready (200/503), and global JSON error handlers (400/403)", async (t) => {
  const origQuery = pool.query.bind(pool);
  const origGet = axios.get;
  const origEnv = { ...process.env };

  t.after(() => {
    pool.query = origQuery;
    axios.get = origGet;
    process.env = origEnv;
    notifier._resetStateForTests();
  });

  process.env.AI_AGENT_URL = "http://127.0.0.1:8000";
  process.env.FRONTEND_URL = "https://allowed.example.com";
  delete process.env.ALERT_WEBHOOK_URL;
  delete process.env.HEALTH_READY_SECRET;

  const { server, baseUrl } = await startTestServer(app);
  t.after(() => server.close());

  // 1. /api/health makes zero DB calls
  let dbCalls = 0;
  pool.query = async () => {
    dbCalls += 1;
    return { rows: [{ "?column?": 1 }] };
  };
  const shallow = await httpRequest(`${baseUrl}/api/health`);
  assert.equal(shallow.status, 200);
  assert.deepEqual(shallow.json, { status: "ok" });
  assert.equal(dbCalls, 0);

  // 2. /api/health/ready returns 200 when Postgres + FastAPI are up
  axios.get = async () => ({
    status: 200,
    data: { status: "ok", cloud_ready: true, python_rss_mb: 42.5 },
  });
  const readyOk = await httpRequest(`${baseUrl}/api/health/ready`);
  assert.equal(readyOk.status, 200);
  assert.equal(readyOk.json.status, "ready");
  assert.equal(readyOk.json.checks.postgres.status, "up");
  assert.equal(readyOk.json.checks.aiAgent.status, "up");

  // 3. /api/health/ready returns 503 when Postgres fails
  pool.query = async () => {
    throw new Error("DB down");
  };
  const readyFail = await httpRequest(`${baseUrl}/api/health/ready`);
  assert.equal(readyFail.status, 503);
  assert.equal(readyFail.json.status, "unhealthy");
  assert.equal(readyFail.json.checks.postgres.status, "down");

  // 4. Malformed JSON returns 400 JSON
  const badJson = await httpRequest(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{bad json",
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error, "Invalid JSON payload.");

  // 5. Disallowed CORS returns 403 JSON
  const badCors = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(badCors.status, 403);
  assert.equal(badCors.json.error, "Not allowed by CORS.");

  // 6. HEALTH_READY_SECRET protects /api/health/ready when set
  pool.query = async () => ({ rows: [{ "?column?": 1 }] });
  process.env.HEALTH_READY_SECRET = "my-health-secret";
  const unauthReady = await httpRequest(`${baseUrl}/api/health/ready`);
  assert.equal(unauthReady.status, 401);
  const authReady = await httpRequest(`${baseUrl}/api/health/ready`, {
    headers: { "X-Health-Secret": "my-health-secret" },
  });
  assert.equal(authReady.status, 200);
  assert.equal(authReady.json.status, "ready");

  // 7. memoryMonitor returns valid nodeRssMb
  const mem = getMemoryStats();
  assert.equal(typeof mem.nodeRssMb, "number");
  assert.ok(mem.nodeRssMb > 0);

  // 8. GET /api/metrics protected by HEALTH_READY_SECRET
  const unauthMetrics = await httpRequest(`${baseUrl}/api/metrics`);
  assert.equal(unauthMetrics.status, 401);
  const authMetrics = await httpRequest(`${baseUrl}/api/metrics`, {
    headers: { "X-Health-Secret": "my-health-secret" },
  });
  assert.equal(authMetrics.status, 200);
  assert.equal(authMetrics.json.status, "ok");
  assert.ok(authMetrics.json.http.last5Min.total > 0);
  assert.ok(authMetrics.json.circuitBreaker);

  // 9. GET /ops protected by HEALTH_READY_SECRET (rejects query secret, supports header & /ops/login cookie)
  const unauthOps = await httpRequest(`${baseUrl}/ops`);
  assert.equal(unauthOps.status, 401);
  assert.ok(unauthOps.text.includes("Admin Ops Console"));

  const querySecretOps = await httpRequest(`${baseUrl}/ops?secret=my-health-secret`);
  assert.equal(querySecretOps.status, 401);

  const badLogin = await httpRequest(`${baseUrl}/ops/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: "wrong-secret" }),
  });
  assert.equal(badLogin.status, 401);

  const loginRes = await fetch(`${baseUrl}/ops/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({ secret: "my-health-secret" }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  assert.ok(setCookie.includes("ops_session="));
  assert.ok(setCookie.includes("HttpOnly"));
  const cookieHeader = setCookie.split(";")[0];

  const authOps = await httpRequest(`${baseUrl}/ops`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(authOps.status, 200);
  assert.ok(authOps.text.includes("Campus Copilot — SOC Telemetry Console"));

  // 10. GET /api/telemetry/stream (SSE) protected and streams initial snapshot via cookie
  const unauthStream = await httpRequest(`${baseUrl}/api/telemetry/stream`);
  assert.equal(unauthStream.status, 401);

  const sseRes = await fetch(`${baseUrl}/api/telemetry/stream`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get("content-type").includes("text/event-stream"));
  const reader = sseRes.body.getReader();
  const { value } = await reader.read();
  const chunk = new TextDecoder().decode(value);
  assert.ok(chunk.includes("event: snapshot"));
  assert.ok(chunk.includes("circuitBreaker"));
  await reader.cancel();

  // 11. Production fail-closed: if HEALTH_READY_SECRET is unset in production, all ops endpoints return 401
  const prevNodeEnv = process.env.NODE_ENV;
  delete process.env.HEALTH_READY_SECRET;
  process.env.NODE_ENV = "production";
  try {
    const prodOps = await httpRequest(`${baseUrl}/ops`);
    const prodMetrics = await httpRequest(`${baseUrl}/api/metrics`);
    const prodReady = await httpRequest(`${baseUrl}/api/health/ready`);
    const prodStream = await httpRequest(`${baseUrl}/api/telemetry/stream`);
    assert.equal(prodOps.status, 401);
    assert.equal(prodMetrics.status, 401);
    assert.equal(prodReady.status, 401);
    assert.equal(prodStream.status, 401);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test("metrics: percentile math (p50/p95), 200-event cap, timeline, and security counters", () => {
  metrics._resetMetricsForTests();
  metrics.recordHttpStatus(403, 12);
  metrics.recordHttpStatus(200, 25);
  for (let i = 1; i <= 100; i++) {
    metrics.recordChatCompletion({ latencyMs: i * 10, tokens: 10, costUsd: 0.001 });
  }
  for (let i = 1; i <= 220; i++) {
    metrics.recordTelemetryEvent({ timestamp: "t", level: "INFO", event: `ev_${i}` });
  }
  metrics.recordTelemetryEvent({ timestamp: "t", level: "WARN", event: "auth_login_failed" });
  metrics.recordTelemetryEvent({
    timestamp: "t",
    level: "WARN",
    event: "alert_firing",
    envelope: { alertKey: "rate_limit_burst" },
  });

  const snap = metrics.getMetricsSnapshot();
  assert.equal(snap.chatLatencyMs.samples, 100);
  assert.equal(snap.chatLatencyMs.p50, 500);
  assert.equal(snap.chatLatencyMs.p95, 950);
  assert.equal(snap.dailyAiUsage.requests, 100);
  assert.equal(snap.dailyAiUsage.tokenUsageEstimated, 1000);
  assert.equal(snap.recentEvents.length, 200);
  assert.equal(snap.recentEvents[0].envelope.alertKey, "rate_limit_burst");
  assert.equal(snap.timeline.length, 30);
  assert.equal(snap.security.corsRejections, 1);
  assert.equal(snap.security.authFailures, 1);
  assert.equal(snap.security.rateLimitBursts, 1);
  metrics._resetMetricsForTests();
});
