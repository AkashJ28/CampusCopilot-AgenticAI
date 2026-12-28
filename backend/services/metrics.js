const EventEmitter = require("events");

const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const BUCKET_MS = 10 * 1000;
const TIMELINE_BUCKETS = 30; // 30 x 10s = 5 minutes
const MAX_CHAT_LATENCY_SAMPLES = 200;
const MAX_HTTP_EVENTS = 5000;
const MAX_RECENT_EVENTS = 200;

const telemetryBus = new EventEmitter();
telemetryBus.setMaxListeners(50);

const httpEvents = [];
const chatLatencies = [];
const recentEvents = [];

function createInitialSecurityStats() {
  return {
    authFailures: 0,
    rateLimitBursts: 0,
    idMismatchBlocks: 0,
    corsRejections: 0,
    upstreamErrors: 0,
  };
}

let securityStats = createInitialSecurityStats();

function getUtcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

let dailyTokens = {
  date: getUtcDateKey(),
  requests: 0,
  completedRequests: 0,
  tokenUsageEstimated: 0,
  estimatedCostUsd: 0,
};

function ensureDailyTokensCurrent() {
  const today = getUtcDateKey();
  if (dailyTokens.date !== today) {
    dailyTokens = {
      date: today,
      requests: 0,
      completedRequests: 0,
      tokenUsageEstimated: 0,
      estimatedCostUsd: 0,
    };
  }
  return dailyTokens;
}

function pruneOldEvents(now) {
  const cutoff = now - ONE_HOUR_MS;
  while (httpEvents.length > 0 && httpEvents[0].ts < cutoff) {
    httpEvents.shift();
  }
}

function recordHttpStatus(statusCode, latencyMs = null) {
  const now = Date.now();
  httpEvents.push({
    ts: now,
    statusCode,
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
  });
  pruneOldEvents(now);
  if (httpEvents.length > MAX_HTTP_EVENTS) {
    httpEvents.splice(0, httpEvents.length - MAX_HTTP_EVENTS);
  }
}

function recordCorsRejection() {
  securityStats.corsRejections += 1;
}

function recordSecuritySignal(kind) {
  if (kind === "rateLimitBurst") securityStats.rateLimitBursts += 1;
  else if (kind === "idMismatchBlock") securityStats.idMismatchBlocks += 1;
  else if (kind === "corsRejection") securityStats.corsRejections += 1;
  else if (kind === "authFailure") securityStats.authFailures += 1;
  else if (kind === "upstreamError") securityStats.upstreamErrors += 1;
}

function recordChatAttempt() {
  const tokens = ensureDailyTokensCurrent();
  tokens.requests += 1;
}

function recordChatCompletion({
  latencyMs,
  tokens = 0,
  costUsd = 0,
  incrementRequest = false,
}) {
  const daily = ensureDailyTokensCurrent();
  if (incrementRequest) {
    daily.requests += 1;
  }
  daily.completedRequests += 1;
  daily.tokenUsageEstimated += Number(tokens) || 0;
  daily.estimatedCostUsd = Number(
    (daily.estimatedCostUsd + (Number(costUsd) || 0)).toFixed(6)
  );

  if (Number.isFinite(latencyMs)) {
    chatLatencies.push(latencyMs);
    if (chatLatencies.length > MAX_CHAT_LATENCY_SAMPLES) {
      chatLatencies.shift();
    }
  }
}

function trackSecuritySignals(entry) {
  const ev = entry.event;
  if (ev === "auth_login_failed") {
    securityStats.authFailures += 1;
  } else if (ev === "ai_agent_upstream_error" || ev === "ai_agent_unreachable") {
    securityStats.upstreamErrors += 1;
  }
}

function recordTelemetryEvent(entry) {
  if (!entry || entry.level === "DEBUG") return;
  trackSecuritySignals(entry);
  recentEvents.unshift(entry);
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents.length = MAX_RECENT_EVENTS;
  }
  telemetryBus.emit("event", entry);
}

function subscribeTelemetry(listener) {
  telemetryBus.on("event", listener);
  return () => telemetryBus.off("event", listener);
}

function summarizeWindow(sinceMs) {
  const counts = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, total: 0 };
  for (const ev of httpEvents) {
    if (ev.ts < sinceMs) continue;
    counts.total += 1;
    if (ev.statusCode >= 500) counts["5xx"] += 1;
    else if (ev.statusCode >= 400) counts["4xx"] += 1;
    else if (ev.statusCode >= 300) counts["3xx"] += 1;
    else if (ev.statusCode >= 200) counts["2xx"] += 1;
  }
  return counts;
}

function buildTimeline(now) {
  const currentBucket = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const startBucket = currentBucket - (TIMELINE_BUCKETS - 1) * BUCKET_MS;
  const buckets = [];

  for (let i = 0; i < TIMELINE_BUCKETS; i++) {
    buckets.push({
      ts: startBucket + i * BUCKET_MS,
      total: 0,
      ok2xx: 0,
      warn4xx: 0,
      err5xx: 0,
    });
  }

  for (const ev of httpEvents) {
    if (ev.ts < startBucket) continue;
    const idx = Math.floor((ev.ts - startBucket) / BUCKET_MS);
    if (idx >= 0 && idx < TIMELINE_BUCKETS) {
      buckets[idx].total += 1;
      if (ev.statusCode >= 500) buckets[idx].err5xx += 1;
      else if (ev.statusCode >= 400) buckets[idx].warn4xx += 1;
      else if (ev.statusCode >= 200 && ev.statusCode < 400) buckets[idx].ok2xx += 1;
    }
  }

  return buckets;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

function getMetricsSnapshot() {
  const now = Date.now();
  pruneOldEvents(now);

  const sortedLatencies = [...chatLatencies].sort((a, b) => a - b);
  const tokenStats = { ...ensureDailyTokensCurrent() };

  const parsedCap = Number(process.env.DAILY_CHAT_LIMIT);
  const dailyLimit =
    Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : 150;

  return {
    http: {
      last5Min: summarizeWindow(now - FIVE_MIN_MS),
      last1Hour: summarizeWindow(now - ONE_HOUR_MS),
    },
    timeline: buildTimeline(now),
    chatLatencyMs: {
      samples: sortedLatencies.length,
      p50: percentile(sortedLatencies, 50),
      p95: percentile(sortedLatencies, 95),
    },
    dailyAiUsage: {
      ...tokenStats,
      limit: dailyLimit,
    },
    security: { ...securityStats },
    recentEvents: [...recentEvents],
  };
}

function _resetMetricsForTests() {
  httpEvents.length = 0;
  chatLatencies.length = 0;
  recentEvents.length = 0;
  securityStats = createInitialSecurityStats();
  dailyTokens = {
    date: getUtcDateKey(),
    requests: 0,
    completedRequests: 0,
    tokenUsageEstimated: 0,
    estimatedCostUsd: 0,
  };
}

module.exports = {
  recordHttpStatus,
  recordCorsRejection,
  recordSecuritySignal,
  recordChatAttempt,
  recordChatCompletion,
  recordTelemetryEvent,
  subscribeTelemetry,
  getMetricsSnapshot,
  _resetMetricsForTests,
};
