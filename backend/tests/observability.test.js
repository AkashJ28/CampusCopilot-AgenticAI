const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const axios = require("axios");
const express = require("express");
const jwt = require("jsonwebtoken");

const notifier = require("../services/notifier");
const metrics = require("../services/metrics");
const logger = require("../utils/logger");
const { createRateLimiter } = require("../middleware/rateLimiter");
const pool = require("../db");
const chatRouter = require("../routes/chat");
const chatService = require("../services/chatService");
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

  // 5. H15: Resolving a remediable alert does NOT call remediation webhook (human still gets resolved notice)
  posts.length = 0;
  const remResolved = await notifier.resolveAlert(
    "express_unhandled_error",
    "Backend Exception Resolved",
    { ok: true }
  );
  assert.equal(remResolved.sent, true);
  assert.equal(remResolved.resolved, true);
  assert.equal(remResolved.envelope.status, "resolved");
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/remediate").length, 0);
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/human").length, 1);

  // 6. H15: Unsigned remediation webhook is blocked without consuming rate-cap slot
  notifier._resetStateForTests();
  process.env.REMEDIATION_MAX_PER_HOUR = "1";
  delete process.env.REMEDIATION_WEBHOOK_SECRET;
  posts.length = 0;
  await notifier.sendCriticalAlert("rem_unsigned_test", "Unsigned Bug", {}, { remediable: true });
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/remediate").length, 0);
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/human").length, 1);

  // Once secret is configured, the slot was not consumed so dispatch succeeds
  process.env.REMEDIATION_WEBHOOK_SECRET = "super_secret_key";
  posts.length = 0;
  await notifier.sendCriticalAlert("rem_signed_after_unsigned", "Signed Bug", {}, { remediable: true });
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/remediate").length, 1);
  assert.equal(posts.filter((p) => p.url === "https://hooks.example.com/human").length, 1);

  // 7. Verify REMEDIATION_MAX_PER_HOUR blast-radius cap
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
  process.env.JWT_SECRET = "test-jwt-secret-key-for-observability";
  process.env.INTERNAL_API_SECRET = "test-internal-api-secret";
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
  let lastAgentConfig = null;
  axios.post = async (_url, _data, config) => {
    agentCalls += 1;
    lastAgentConfig = config;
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
    req.user = {
      userId: 1,
      role: "Student",
      studentId: 101,
      professorId: null,
      tokenVersion: 2,
      name: "Test",
      email: "t@e.com",
      entryDate: "2024-08-01",
    };
    next();
  });
  testApp.use("/api/chat", chatRouter);

  const { server, baseUrl } = await startTestServer(testApp);
  t.after(() => server.close());

  // 1..3 ok + assert cross-service auth headers (Shared Contract A)
  for (let i = 0; i < 3; i++) {
    const r = await httpRequest(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    assert.equal(r.status, 200);
  }
  assert.ok(lastAgentConfig?.headers);
  assert.equal(lastAgentConfig.headers["X-Internal-Key"], "test-internal-api-secret");
  assert.equal(lastAgentConfig.headers["X-Request-Id"], "req_test_1");
  assert.ok(lastAgentConfig.headers.Authorization.startsWith("Bearer "));
  const sentToken = lastAgentConfig.headers.Authorization.slice("Bearer ".length);
  const decoded = jwt.verify(sentToken, process.env.JWT_SECRET, {
    algorithms: ["HS256"],
  });
  assert.equal(decoded.userId, 1);
  assert.equal(decoded.role, "Student");
  assert.equal(decoded.studentId, 101);
  assert.equal(decoded.professorId, null);
  assert.equal(decoded.tokenVersion, 2);
  assert.equal(decoded.name, "Test");
  assert.equal(decoded.entryDate, "2024-08-01");
  assert.ok(decoded.exp - decoded.iat <= 300);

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

test("chatService: C8 half-open daily-cap deadlock, C3 malformed response, message validation & auth fail-closed", async (t) => {
  const origPost = axios.post;
  const origEnv = { ...process.env };

  t.after(() => {
    axios.post = origPost;
    process.env = origEnv;
    chatService._resetForTests();
    notifier._resetStateForTests();
  });

  process.env.AI_AGENT_URL = "http://127.0.0.1:8000";
  process.env.JWT_SECRET = "test-jwt-secret-c8";
  process.env.INTERNAL_API_SECRET = "test-internal-secret-c8";
  process.env.NODE_ENV = "test";
  process.env.ENABLE_RATE_LIMIT = "true";
  process.env.DAILY_CHAT_LIMIT = "1";
  process.env.CIRCUIT_BREAKER_THRESHOLD = "1";
  process.env.CIRCUIT_BREAKER_COOLDOWN_MS = "50";
  delete process.env.ALERT_WEBHOOK_URL;
  delete process.env.REMEDIATION_WEBHOOK_URL;

  chatService._resetForTests();
  notifier._resetStateForTests();

  const user = {
    userId: 7,
    role: "Student",
    studentId: 707,
    professorId: null,
    name: "Alice",
    entryDate: "2024-01-01",
  };

  // Input validation (non-string, whitespace, >2000 chars matching ai-agent Query.query)
  assert.equal((await chatService.askAgent({ user, message: 123, requestId: "r_v1" })).statusCode, 400);
  assert.equal((await chatService.askAgent({ user, message: "   ", requestId: "r_v2" })).statusCode, 400);
  assert.equal((await chatService.askAgent({ user, message: "a".repeat(2001), requestId: "r_v3" })).statusCode, 400);

  // Fail closed when INTERNAL_API_SECRET is missing outside test
  let called = 0;
  axios.post = async () => {
    called += 1;
    return { data: { response: "ok", metadata: { tier: "cloud" } } };
  };
  delete process.env.INTERNAL_API_SECRET;
  process.env.NODE_ENV = "production";
  const missingInternal = await chatService.askAgent({ user, message: "hi", requestId: "r_int" });
  assert.equal(missingInternal.ok, false);
  assert.ok(missingInternal.statusCode === 500 || missingInternal.statusCode === 503);
  assert.equal(called, 0);

  // Restore secret + test env
  process.env.INTERNAL_API_SECRET = "test-internal-secret-c8";
  process.env.NODE_ENV = "test";

  // Fail closed when JWT_SECRET is missing (even in test)
  delete process.env.JWT_SECRET;
  const missingJwt = await chatService.askAgent({ user, message: "hi", requestId: "r_jwt" });
  assert.equal(missingJwt.ok, false);
  assert.equal(missingJwt.statusCode, 500);
  assert.equal(called, 0);
  process.env.JWT_SECRET = "test-jwt-secret-c8";

  // C3: Malformed / empty AI response returns 502 and opens breaker (does NOT reset breaker)
  axios.post = async () => {
    called += 1;
    return { data: { response: "   ", metadata: { tier: "cloud" } } };
  };
  const badReply = await chatService.askAgent({ user, message: "trigger bad", requestId: "r_bad" });
  assert.equal(badReply.ok, false);
  assert.equal(badReply.statusCode, 502);
  assert.equal(chatService.getCircuitBreakerState().state, "open");

  // Wait for cooldown so breaker enters half_open while dailyUsage.count === 1 === DAILY_CHAT_LIMIT
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(chatService.getCircuitBreakerState().state, "half_open");

  // C8: Half-open probe hitting DAILY_CHAT_LIMIT returns 429 WITHOUT locking halfOpenInFlight
  const capped = await chatService.askAgent({ user, message: "capped", requestId: "r_cap" });
  assert.equal(capped.ok, false);
  assert.equal(capped.statusCode, 429);
  assert.equal(chatService.getCircuitBreakerState().state, "half_open");

  // Simulate cap increase / next day reset -> subsequent probe succeeds and closes breaker
  process.env.DAILY_CHAT_LIMIT = "5";
  axios.post = async () => {
    called += 1;
    return { data: { response: "recovered!", metadata: { tier: "cloud" } } };
  };
  const recovered = await chatService.askAgent({ user, message: "recover", requestId: "r_rec" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.reply, "recovered!");
  assert.equal(chatService.getCircuitBreakerState().state, "closed");

  // Half-open probe receiving 4xx resets breaker instead of sticking in half_open
  process.env.CIRCUIT_BREAKER_THRESHOLD = "1";
  axios.post = async () => {
    throw Object.assign(new Error("boom"), { response: { status: 500 } });
  };
  const failOpen = await chatService.askAgent({ user, message: "open again", requestId: "r_open2" });
  assert.equal(failOpen.statusCode, 500);
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(chatService.getCircuitBreakerState().state, "half_open");
  axios.post = async () => {
    throw Object.assign(new Error("bad req"), { response: { status: 400 } });
  };
  await chatService.askAgent({ user, message: "4xx probe", requestId: "r_4xx" });
  assert.equal(chatService.getCircuitBreakerState().state, "closed");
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
  process.env.NODE_ENV = "test";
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

  // 10b. M16: SSE connection cap returns 503 when saturated; closeAllSseClients cleans up (M4)
  const prevMaxSse = process.env.OPS_SSE_MAX_CLIENTS;
  process.env.OPS_SSE_MAX_CLIENTS = "1";
  try {
    const cappedRes = await fetch(`${baseUrl}/api/telemetry/stream`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(cappedRes.status, 503);
    assert.equal(app.getActiveSseClientCount(), 1);
    app.closeAllSseClients();
    assert.equal(app.getActiveSseClientCount(), 0);
  } finally {
    if (prevMaxSse === undefined) delete process.env.OPS_SSE_MAX_CLIENTS;
    else process.env.OPS_SSE_MAX_CLIENTS = prevMaxSse;
    await reader.cancel().catch(() => {});
  }

  // 10c. M16: ops_session carries jti (3 parts) and /ops/logout revokes it server-side
  const sessionValue = cookieHeader.slice("ops_session=".length);
  assert.equal(sessionValue.split(".").length, 3);
  const logoutRes = await fetch(`${baseUrl}/ops/logout`, {
    method: "POST",
    headers: { Cookie: cookieHeader, Origin: baseUrl },
  });
  assert.equal(logoutRes.status, 200);
  const replayOps = await httpRequest(`${baseUrl}/ops`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(replayOps.status, 401);
  const replayMetrics = await httpRequest(`${baseUrl}/api/metrics`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(replayMetrics.status, 401);

  // 11. H14 fail-closed: if HEALTH_READY_SECRET is unset in any non-test env, all ops endpoints return 401
  const prevNodeEnv = process.env.NODE_ENV;
  delete process.env.HEALTH_READY_SECRET;
  try {
    for (const envName of ["production", "staging", "development"]) {
      process.env.NODE_ENV = envName;
      const envOps = await httpRequest(`${baseUrl}/ops`);
      const envMetrics = await httpRequest(`${baseUrl}/api/metrics`);
      const envReady = await httpRequest(`${baseUrl}/api/health/ready`);
      const envStream = await httpRequest(`${baseUrl}/api/telemetry/stream`);
      assert.equal(envOps.status, 401, `expected /ops 401 in ${envName}`);
      assert.equal(envMetrics.status, 401, `expected /api/metrics 401 in ${envName}`);
      assert.equal(envReady.status, 401, `expected /api/health/ready 401 in ${envName}`);
      assert.equal(envStream.status, 401, `expected /api/telemetry/stream 401 in ${envName}`);
    }
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }

  // 12. H14 rate limit: repeated wrong X-Health-Secret attempts return 429 with Retry-After
  process.env.HEALTH_READY_SECRET = "my-health-secret";
  process.env.HEALTH_AUTH_RATE_LIMIT_MAX = "3";
  const attackerHeaders = {
    "X-Health-Secret": "wrong-secret",
    "X-Forwarded-For": "203.0.113.50",
  };
  for (let i = 0; i < 3; i++) {
    const attempt = await httpRequest(`${baseUrl}/api/metrics`, {
      headers: attackerHeaders,
    });
    assert.equal(attempt.status, 401);
  }
  const blockedAttempt = await httpRequest(`${baseUrl}/api/health/ready`, {
    headers: {
      "X-Health-Secret": "my-health-secret",
      "X-Forwarded-For": "203.0.113.50",
    },
  });
  assert.equal(blockedAttempt.status, 429);
  assert.ok(blockedAttempt.headers.get("retry-after"));

  // Different client IP with valid secret still succeeds
  const legitimateProbe = await httpRequest(`${baseUrl}/api/metrics`, {
    headers: {
      "X-Health-Secret": "my-health-secret",
      "X-Forwarded-For": "203.0.113.51",
    },
  });
  assert.equal(legitimateProbe.status, 200);
});

test("metrics: percentile math (p50/p95), 200-event cap, timeline, and security counters", () => {
  metrics._resetMetricsForTests();
  // M15: arbitrary 403s must NOT count as corsRejections
  metrics.recordHttpStatus(403, 12);
  metrics.recordHttpStatus(200, 25);
  metrics.recordCorsRejection();
  for (let i = 1; i <= 100; i++) {
    metrics.recordChatAttempt();
    metrics.recordChatCompletion({ latencyMs: i * 10, tokens: 10, costUsd: 0.001 });
  }
  for (let i = 1; i <= 220; i++) {
    metrics.recordTelemetryEvent({ timestamp: "t", level: "INFO", event: `ev_${i}` });
  }
  metrics.recordTelemetryEvent({ timestamp: "t", level: "WARN", event: "auth_login_failed" });
  metrics.recordSecuritySignal("rateLimitBurst");
  metrics.recordSecuritySignal("idMismatchBlock");

  const snap = metrics.getMetricsSnapshot();
  assert.equal(snap.chatLatencyMs.samples, 100);
  assert.equal(snap.chatLatencyMs.p50, 500);
  assert.equal(snap.chatLatencyMs.p95, 950);
  assert.equal(snap.dailyAiUsage.requests, 100);
  assert.equal(snap.dailyAiUsage.completedRequests, 100);
  assert.equal(snap.dailyAiUsage.tokenUsageEstimated, 1000);
  assert.equal(snap.recentEvents.length, 200);
  assert.equal(snap.timeline.length, 30);
  assert.equal(snap.security.corsRejections, 1);
  assert.equal(snap.security.authFailures, 1);
  assert.equal(snap.security.rateLimitBursts, 1);
  assert.equal(snap.security.idMismatchBlocks, 1);
  metrics._resetMetricsForTests();
});

test("M3 & M6: production ENABLE_RATE_LIMIT guard, maxKeys cap, TRUST_PROXY_HOPS, and alert envelope sanitization", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const {
    createRateLimiter,
    isRateLimitDisabled,
    _resetRateLimiterWarningsForTests,
  } = require("../middleware/rateLimiter");

  const origNodeEnv = process.env.NODE_ENV;
  const origEnable = process.env.ENABLE_RATE_LIMIT;
  const origProxy = process.env.TRUST_PROXY_HOPS;
  const origStderr = process.stderr.write;

  t.after(() => {
    process.env.NODE_ENV = origNodeEnv;
    if (origEnable === undefined) delete process.env.ENABLE_RATE_LIMIT;
    else process.env.ENABLE_RATE_LIMIT = origEnable;
    if (origProxy === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = origProxy;
    process.stderr.write = origStderr;
    _resetRateLimiterWarningsForTests();
  });

  process.stderr.write = () => true;

  // ENABLE_RATE_LIMIT=false MUST be ignored in production
  _resetRateLimiterWarningsForTests();
  process.env.NODE_ENV = "production";
  process.env.ENABLE_RATE_LIMIT = "false";
  assert.equal(isRateLimitDisabled(), false);

  const limiter = createRateLimiter({ windowMs: 60000, max: 1, maxKeys: 2 });
  const callLimiter = (ip) => {
    let status = 200;
    let nextCalled = false;
    const req = { ip };
    const res = {
      setHeader() {},
      status(code) { status = code; return res; },
      json() { return res; },
    };
    limiter(req, res, () => { nextCalled = true; });
    return { status, nextCalled };
  };
  assert.equal(callLimiter("1.1.1.1").nextCalled, true);
  assert.equal(callLimiter("1.1.1.1").status, 429);
  // Bounded maxKeys eviction accepts new keys without throwing
  assert.equal(callLimiter("2.2.2.2").nextCalled, true);
  assert.equal(callLimiter("3.3.3.3").nextCalled, true);

  // Outside production, ENABLE_RATE_LIMIT=false is allowed
  process.env.NODE_ENV = "test";
  assert.equal(isRateLimitDisabled(), true);

  // TRUST_PROXY_HOPS parsing
  delete process.env.TRUST_PROXY_HOPS;
  assert.equal(app.resolveTrustProxyHops(), 1);
  process.env.TRUST_PROXY_HOPS = "2";
  assert.equal(app.resolveTrustProxyHops(), 2);
  process.env.TRUST_PROXY_HOPS = "invalid";
  assert.equal(app.resolveTrustProxyHops(), 1);

  // M6: notifier.sanitizeAlertContext redacts emails, tokens, DB URLs, and truncates long messages
  const sanitized = notifier.sanitizeAlertContext({
    message: `DB error for user@uni.edu postgresql://u:supersecret@host/db Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890 ${"x".repeat(300)}`,
    route: "/api/auth/login",
  });
  assert.ok(!sanitized.message.includes("user@uni.edu"));
  assert.ok(sanitized.message.includes("[EMAIL_REDACTED]"));
  assert.ok(!sanitized.message.includes("supersecret"));
  assert.ok(!sanitized.message.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(sanitized.message.endsWith("...[truncated]"));
  assert.equal(sanitized.route, "/api/auth/login");

  // Source check: alert call sites must not forward raw err.message
  for (const rel of ["routes/auth.js", "services/chatService.js", "db.js", "index.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
    const alertBlocks = src.match(/sendCriticalAlert\([\s\S]*?\}\s*\)/g) || [];
    for (const blk of alertBlocks) {
      assert.ok(!/err\.message|\bmessage\b\s*[,}]/.test(blk), `raw message leaked in ${rel}: ${blk.slice(0, 120)}`);
    }
  }
});

test("M1 CORS, M6 Request-Id/Error JSON, and M7 Security Headers", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const origQuery = pool.query.bind(pool);
  const origGet = axios.get;
  const origEnv = { ...process.env };
  const origLog = console.log;
  const origError = console.error;
  const capturedLogs = [];

  t.after(() => {
    pool.query = origQuery;
    axios.get = origGet;
    process.env = origEnv;
    console.log = origLog;
    console.error = origError;
    notifier._resetStateForTests();
    metrics._resetMetricsForTests();
  });

  console.log = (...args) => capturedLogs.push(args.join(" "));
  console.error = (...args) => capturedLogs.push(args.join(" "));

  notifier._resetStateForTests();
  metrics._resetMetricsForTests();
  process.env.AI_AGENT_URL = "http://127.0.0.1:8000";
  process.env.HEALTH_READY_SECRET = "ops-sec-test";
  process.env.NODE_ENV = "test";

  const { server, baseUrl } = await startTestServer(app);
  t.after(() => server.close());

  // M1: FRONTEND_URL="*" rejects cross-origin requests with credentials
  process.env.FRONTEND_URL = "*";
  const wildcardRes = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(wildcardRes.status, 403);
  assert.equal(wildcardRes.headers.get("access-control-allow-origin"), null);
  assert.equal(wildcardRes.headers.get("access-control-allow-credentials"), null);

  // M1: Wildcard mixed with explicit origin filters out "*" and exposes X-Request-Id for allowed origin
  process.env.FRONTEND_URL = "*, https://allowed.example.com/";
  const evilMixed = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(evilMixed.status, 403);
  const allowedMixed = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "https://allowed.example.com" },
  });
  assert.equal(allowedMixed.status, 200);
  assert.equal(
    allowedMixed.headers.get("access-control-allow-origin"),
    "https://allowed.example.com"
  );
  assert.equal(allowedMixed.headers.get("access-control-allow-credentials"), "true");
  assert.ok(
    (allowedMixed.headers.get("access-control-expose-headers") || "").includes("X-Request-Id")
  );

  // M1: Missing Origin returns no wildcard or allow-origin reflection
  const noOriginRes = await httpRequest(`${baseUrl}/api/health`);
  assert.equal(noOriginRes.status, 200);
  assert.equal(noOriginRes.headers.get("access-control-allow-origin"), null);
  assert.equal(noOriginRes.headers.get("access-control-allow-credentials"), null);

  // M1: FRONTEND_URL unset in production rejects cross-origin requests (incl. localhost and Host match)
  delete process.env.FRONTEND_URL;
  delete process.env.PUBLIC_BASE_URL;
  process.env.NODE_ENV = "production";
  const prodCrossOrigin = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(prodCrossOrigin.status, 403);
  const prodLocalhost = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(prodLocalhost.status, 403);
  const prodSameOriginUntrusted = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: baseUrl },
  });
  assert.equal(prodSameOriginUntrusted.status, 403);

  // M1: PUBLIC_BASE_URL allows explicit configured origin in production
  process.env.PUBLIC_BASE_URL = baseUrl;
  const prodPublicAllowed = await httpRequest(`${baseUrl}/api/health`, {
    headers: { Origin: baseUrl },
  });
  assert.equal(prodPublicAllowed.status, 200);
  assert.equal(prodPublicAllowed.headers.get("access-control-allow-origin"), baseUrl);

  // M7: Security headers + HSTS in production, no X-Powered-By
  assert.equal(prodPublicAllowed.headers.get("x-powered-by"), null);
  assert.equal(prodPublicAllowed.headers.get("x-content-type-options"), "nosniff");
  assert.equal(prodPublicAllowed.headers.get("x-frame-options"), "DENY");
  assert.equal(
    prodPublicAllowed.headers.get("referrer-policy"),
    "strict-origin-when-cross-origin"
  );
  assert.equal(
    prodPublicAllowed.headers.get("permissions-policy"),
    "camera=(), microphone=(), geolocation=()"
  );
  assert.equal(
    prodPublicAllowed.headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains"
  );
  assert.equal(
    prodPublicAllowed.headers.get("content-security-policy"),
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
  );

  // M7: /ops login HTML uses unique per-request CSP nonce
  process.env.NODE_ENV = "test";
  const opsLogin1 = await httpRequest(`${baseUrl}/ops`);
  const opsLogin2 = await httpRequest(`${baseUrl}/ops`);
  assert.equal(opsLogin1.status, 401);
  const csp1 = opsLogin1.headers.get("content-security-policy") || "";
  const csp2 = opsLogin2.headers.get("content-security-policy") || "";
  const nonceMatch1 = csp1.match(/script-src 'nonce-([^']+)'/);
  const nonceMatch2 = csp2.match(/script-src 'nonce-([^']+)'/);
  assert.ok(nonceMatch1 && nonceMatch2);
  assert.notEqual(nonceMatch1[1], nonceMatch2[1]);
  assert.ok(opsLogin1.text.includes(`<script nonce="${nonceMatch1[1]}">`));
  assert.ok(opsLogin1.text.includes(`<style nonce="${nonceMatch1[1]}">`));
  assert.ok(csp1.includes(`style-src 'nonce-${nonceMatch1[1]}'`));

  // M7: /ops dashboard uses exact SHA-256 hash CSP for inline script/style (no unsafe-inline)
  const opsDash = await httpRequest(`${baseUrl}/ops`, {
    headers: { "X-Health-Secret": "ops-sec-test" },
  });
  assert.equal(opsDash.status, 200);
  const dashCsp = opsDash.headers.get("content-security-policy") || "";
  const opsHtml = fs
    .readFileSync(path.join(__dirname, "..", "views", "ops.html"), "utf8")
    .replace(/\r\n/g, "\n");
  const scriptContent = opsHtml.match(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/i)[1];
  const styleContent = opsHtml.match(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/i)[1];
  const scriptHash = crypto.createHash("sha256").update(scriptContent, "utf8").digest("base64");
  const styleHash = crypto.createHash("sha256").update(styleContent, "utf8").digest("base64");
  assert.ok(dashCsp.includes(`script-src 'sha256-${scriptHash}'`));
  assert.ok(dashCsp.includes(`style-src 'sha256-${styleHash}'`));
  assert.ok(!dashCsp.includes("unsafe-inline"));

  // M6: Invalid X-Request-Id values are replaced with UUIDs
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const badId of ["bad id with spaces", "a".repeat(65), "bad;id!@#"]) {
    const res = await httpRequest(`${baseUrl}/api/health`, {
      headers: { "X-Request-Id": badId },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("x-request-id") || "", uuidRe);
  }

  // M6: Valid X-Request-Id is echoed and forwarded to AI agent /health
  pool.query = async () => ({ rows: [{ "?column?": 1 }] });
  let forwardedReqId = null;
  axios.get = async (_url, config) => {
    forwardedReqId = config?.headers?.["X-Request-Id"] || null;
    return { status: 200, data: { status: "ok", cloud_ready: true, python_rss_mb: 33.3 } };
  };
  const validId = "req_valid.1-2_3";
  const readyTrace = await httpRequest(`${baseUrl}/api/health/ready?secret=should_strip`, {
    headers: {
      "X-Health-Secret": "ops-sec-test",
      "X-Request-Id": validId,
    },
  });
  assert.equal(readyTrace.status, 200);
  assert.equal(readyTrace.headers.get("x-request-id"), validId);
  assert.equal(forwardedReqId, validId);

  // M6: Query strings stripped from logged HTTP paths
  const readyLog = capturedLogs.find((line) => line.includes(`"requestId":"${validId}"`));
  assert.ok(readyLog);
  const parsedReadyLog = JSON.parse(readyLog);
  assert.equal(parsedReadyLog.path, "/api/health/ready");
  assert.ok(!readyLog.includes("should_strip"));

  // M6 + M9: Global 500 error handler echoes requestId, strips query string & stack from telemetry, uses express_route_error
  const errHandlerLayer = app.router.stack.find((layer) => layer.handle.length === 4);
  assert.ok(errHandlerLayer);
  let capturedStatus = null;
  let capturedBody = null;
  const fakeReq = {
    requestId: "req_500_trace",
    originalUrl: "/api/boom?password=hidden_query_val",
  };
  const fakeRes = {
    status(code) {
      capturedStatus = code;
      return this;
    },
    json(body) {
      capturedBody = body;
      return this;
    },
  };
  const fakeErr = new Error("kaboom");
  errHandlerLayer.handle(fakeErr, fakeReq, fakeRes, () => {});
  assert.equal(capturedStatus, 500);
  assert.deepEqual(capturedBody, {
    error: "Internal server error.",
    requestId: "req_500_trace",
  });
  const snap = metrics.getMetricsSnapshot();
  const errEvent = snap.recentEvents.find(
    (e) => e.event === "express_unhandled_error" && e.requestId === "req_500_trace"
  );
  assert.ok(errEvent);
  assert.equal(errEvent.route, "/api/boom");
  assert.equal("stack" in errEvent, false);
  assert.ok(!JSON.stringify(snap.recentEvents).includes("hidden_query_val"));
  const alertKeys = notifier.getActiveAlerts().map((a) => a.alertKey);
  assert.ok(alertKeys.includes("express_route_error"));
});

test("M6 logger: expanded redaction keys, regex redaction, truncation, circular safety, and stack stripping", (t) => {
  const origLog = console.log;
  const origError = console.error;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  console.error = (...args) => lines.push(args.join(" "));
  t.after(() => {
    console.log = origLog;
    console.error = origError;
    metrics._resetMetricsForTests();
  });

  metrics._resetMetricsForTests();

  const circular = { label: "root" };
  circular.self = circular;
  const shared = { tag: "shared" };

  logger.error("security_test_event", {
    telegram_bot_token: "123:secret",
    telegram_webhook_secret: "whsec",
    alert_webhook_url: "https://hooks.example.com/alert",
    remediation_webhook_url: "https://hooks.example.com/rem",
    secret: "topsecret",
    access_token: "acc123",
    refresh_token: "ref123",
    "X-Telegram-Bot-Api-Secret-Token": "tgsec",
    "X-Health-Secret": "hsec",
    "X-Internal-Key": "ikey",
    "Set-Cookie": "ops_session=abc; HttpOnly",
    tgUrl: "https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage",
    authHeaderText: "Failed with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123def456.sig789",
    dbUrlText: "Error connecting to postgresql://campus:MySuperPass@db.neon.tech/campus?sslmode=require",
    longString: "x".repeat(1200),
    longArray: Array.from({ length: 65 }, (_, i) => i),
    circular,
    sharedA: shared,
    sharedB: shared,
    stack: "Error: boom\n    at secretFile.js:1:1",
    nested: { stack: "nested stack trace", ok: true },
  });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  for (const key of [
    "telegram_bot_token",
    "telegram_webhook_secret",
    "alert_webhook_url",
    "remediation_webhook_url",
    "secret",
    "access_token",
    "refresh_token",
    "X-Telegram-Bot-Api-Secret-Token",
    "X-Health-Secret",
    "X-Internal-Key",
    "Set-Cookie",
  ]) {
    assert.equal(parsed[key], "[REDACTED]", `expected ${key} to be redacted`);
  }

  assert.ok(parsed.tgUrl.includes("bot[REDACTED]"));
  assert.ok(!parsed.tgUrl.includes("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"));
  assert.ok(parsed.authHeaderText.includes("Bearer [REDACTED]"));
  assert.ok(!parsed.authHeaderText.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.equal(
    parsed.dbUrlText,
    "Error connecting to postgresql://campus:[REDACTED]@db.neon.tech/campus?sslmode=require"
  );
  assert.ok(parsed.longString.endsWith("...[truncated]"));
  assert.equal(parsed.longString.length, 1000 + "...[truncated]".length);
  assert.equal(parsed.longArray.length, 51);
  assert.equal(parsed.longArray[50], "[truncated 15 items]");
  assert.equal(parsed.circular.self, "[Circular]");
  assert.deepEqual(parsed.sharedA, { tag: "shared" });
  assert.deepEqual(parsed.sharedB, { tag: "shared" });

  // Telemetry copy omits top-level and nested stack traces
  const telemetryEvent = metrics.getMetricsSnapshot().recentEvents[0];
  assert.equal("stack" in telemetryEvent, false);
  assert.equal("stack" in telemetryEvent.nested, false);
  assert.equal(telemetryEvent.nested.ok, true);

  // Object > 50 keys truncation
  const bigObj = {};
  for (let i = 0; i < 60; i++) {
    bigObj[`k${i}`] = i;
  }
  const sanitizedBig = logger.sanitizeValue(bigObj);
  assert.equal(Object.keys(sanitizedBig).filter((k) => k.startsWith("k")).length, 50);
  assert.equal(sanitizedBig._truncatedKeys, 10);
});

test("M9 notifier: cooldown survives resolve, incidentId random suffix, distinct alertKeys, activeAlerts cap & TTL", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const origPost = axios.post;
  const origDateNow = Date.now;
  const origEnv = { ...process.env };

  t.after(() => {
    axios.post = origPost;
    Date.now = origDateNow;
    process.env = origEnv;
    notifier._resetStateForTests();
  });

  notifier._resetStateForTests();
  delete process.env.ALERT_WEBHOOK_URL;
  delete process.env.REMEDIATION_WEBHOOK_URL;

  // 1. incidentId includes 6-hex random suffix
  const first = await notifier.sendCriticalAlert("flap_key", "Flap Alert", {}, { cooldownMs: 60000 });
  assert.equal(first.sent, true);
  assert.match(first.envelope.incidentId, /^inc_\d+_flap_key_[0-9a-f]{6}$/);

  // 2. Resolving does NOT clear cooldown -> immediate re-fire is suppressed
  const resolved = await notifier.resolveAlert("flap_key", "Flap Resolved");
  assert.equal(resolved.resolved, true);
  const refireSuppressed = await notifier.sendCriticalAlert("flap_key", "Flap Again", {}, { cooldownMs: 60000 });
  assert.equal(refireSuppressed.sent, false);
  assert.equal(refireSuppressed.suppressed, true);
  assert.equal(refireSuppressed.suppressedCount, 1);

  // Firing again with cooldownMs: 0 produces a different random suffix
  const refireSent = await notifier.sendCriticalAlert("flap_key", "Flap Again", {}, { cooldownMs: 0 });
  assert.equal(refireSent.sent, true);
  assert.notEqual(refireSent.envelope.incidentId, first.envelope.incidentId);

  // 3. activeAlerts capped at MAX_ACTIVE_ALERTS (100)
  notifier._resetStateForTests();
  for (let i = 0; i < 105; i++) {
    await notifier.sendCriticalAlert(`cap_key_${i}`, `Alert ${i}`, {}, { cooldownMs: 0 });
  }
  const activeAfterCap = notifier.getActiveAlerts();
  assert.equal(activeAfterCap.length, notifier.MAX_ACTIVE_ALERTS);
  assert.ok(!activeAfterCap.some((a) => a.alertKey === "cap_key_0"));
  assert.ok(activeAfterCap.some((a) => a.alertKey === "cap_key_104"));

  // 4. TTL pruning removes entries older than ACTIVE_ALERT_TTL_MS
  const fakeNow = origDateNow() + notifier.ACTIVE_ALERT_TTL_MS + 5000;
  Date.now = () => fakeNow;
  assert.equal(notifier.getActiveAlerts().length, 0);
  Date.now = origDateNow;

  // 5. Distinct alertKeys present in backend/index.js
  const indexSrc = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  for (const expectedKey of [
    "rate_limit_burst_auth",
    "rate_limit_burst_chat",
    "express_route_error",
    "express_unhandled_rejection",
    "express_uncaught_exception",
  ]) {
    assert.ok(indexSrc.includes(`"${expectedKey}"`), `missing alertKey ${expectedKey}`);
  }
  assert.ok(!indexSrc.includes(`"rate_limit_burst"`));
  assert.doesNotMatch(indexSrc, /sendCriticalAlert\(\s*"express_unhandled_error"/);
});
