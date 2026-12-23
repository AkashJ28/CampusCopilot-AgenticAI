const EventEmitter = require("events");

const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_CHAT_LATENCY_SAMPLES = 200;
const MAX_HTTP_EVENTS = 5000;
const MAX_RECENT_EVENTS = 50;

const telemetryBus = new EventEmitter();
telemetryBus.setMaxListeners(50);

const httpEvents = [];
const chatLatencies = [];
const recentEvents = [];

function getUtcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

let dailyTokens = {
  date: getUtcDateKey(),
  requests: 0,
  tokenUsageEstimated: 0,
  estimatedCostUsd: 0,
};

function pruneOldEvents(now) {
  const cutoff = now - ONE_HOUR_MS;
  while (httpEvents.length > 0 && httpEvents[0].ts < cutoff) {
    httpEvents.shift();
  }
}

function recordHttpStatus(statusCode) {
  const now = Date.now();
  httpEvents.push({ ts: now, statusCode });
  pruneOldEvents(now);
  if (httpEvents.length > MAX_HTTP_EVENTS) {
    httpEvents.splice(0, httpEvents.length - MAX_HTTP_EVENTS);
  }
}

function recordChatCompletion({ latencyMs, tokens = 0, costUsd = 0 }) {
  const today = getUtcDateKey();
  if (dailyTokens.date !== today) {
    dailyTokens = {
      date: today,
      requests: 0,
      tokenUsageEstimated: 0,
      estimatedCostUsd: 0,
    };
  }
  dailyTokens.requests += 1;
  dailyTokens.tokenUsageEstimated += Number(tokens) || 0;
  dailyTokens.estimatedCostUsd = Number(
    (dailyTokens.estimatedCostUsd + (Number(costUsd) || 0)).toFixed(6)
  );

  if (Number.isFinite(latencyMs)) {
    chatLatencies.push(latencyMs);
    if (chatLatencies.length > MAX_CHAT_LATENCY_SAMPLES) {
      chatLatencies.shift();
    }
  }
}

function recordTelemetryEvent(entry) {
  if (!entry || entry.level === "DEBUG") return;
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
  const today = getUtcDateKey();
  const tokenStats =
    dailyTokens.date === today
      ? { ...dailyTokens }
      : { date: today, requests: 0, tokenUsageEstimated: 0, estimatedCostUsd: 0 };

  return {
    http: {
      last5Min: summarizeWindow(now - FIVE_MIN_MS),
      last1Hour: summarizeWindow(now - ONE_HOUR_MS),
    },
    chatLatencyMs: {
      samples: sortedLatencies.length,
      p50: percentile(sortedLatencies, 50),
      p95: percentile(sortedLatencies, 95),
    },
    dailyAiUsage: tokenStats,
    recentEvents: [...recentEvents],
  };
}

function _resetMetricsForTests() {
  httpEvents.length = 0;
  chatLatencies.length = 0;
  recentEvents.length = 0;
  dailyTokens = {
    date: getUtcDateKey(),
    requests: 0,
    tokenUsageEstimated: 0,
    estimatedCostUsd: 0,
  };
}

module.exports = {
  recordHttpStatus,
  recordChatCompletion,
  recordTelemetryEvent,
  subscribeTelemetry,
  getMetricsSnapshot,
  _resetMetricsForTests,
};
