const crypto = require("crypto");
const axios = require("axios");
const logger = require("../utils/logger");

const ONE_HOUR_MS = 60 * 60 * 1000;
const DISCORD_MAX_CHARS = 1950;
const MAX_ACTIVE_ALERTS = 100;
const ACTIVE_ALERT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ALERT_TEXT_LENGTH = 200;
const EMAIL_VALUE_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const CONTROL_CHAR_RE = /[\r\n\t\x00-\x1f\x7f]+/g;

function sanitizeAlertText(value, maxLen = MAX_ALERT_TEXT_LENGTH) {
  let out = logger.redactAndTruncateString(String(value || ""));
  out = out.replace(CONTROL_CHAR_RE, " ").replace(EMAIL_VALUE_RE, "[EMAIL_REDACTED]").trim();
  if (out.length > maxLen) {
    out = `${out.slice(0, maxLen)}...[truncated]`;
  }
  return out;
}

function sanitizeAlertContext(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return {};
  }
  const base = logger.sanitizeValue(details);
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    return {};
  }
  const sensitiveTextKeys = new Set(["message", "error", "detail", "stack"]);
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (sensitiveTextKeys.has(k.toLowerCase()) && typeof v === "string") {
      out[k] = sanitizeAlertText(v);
    } else if (typeof v === "string") {
      out[k] = v.replace(CONTROL_CHAR_RE, " ").replace(EMAIL_VALUE_RE, "[EMAIL_REDACTED]");
    } else {
      out[k] = v;
    }
  }
  return out;
}

const lastSentAt = new Map();
const suppressedCounts = new Map();
const activeAlerts = new Map();
const remediationTimestamps = [];

function pruneActiveAlerts(now = Date.now()) {
  const cutoff = now - ACTIVE_ALERT_TTL_MS;
  for (const [key, entry] of activeAlerts.entries()) {
    const ts = entry.updatedAt ?? entry.createdAt ?? 0;
    if (ts <= cutoff) {
      activeAlerts.delete(key);
    }
  }
  while (activeAlerts.size > MAX_ACTIVE_ALERTS) {
    const oldestKey = activeAlerts.keys().next().value;
    if (oldestKey === undefined) break;
    activeAlerts.delete(oldestKey);
  }
}

function getDefaultCooldownMs() {
  const minutes = Number(process.env.ALERT_COOLDOWN_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 10) * 60 * 1000;
}

function getRemediationMaxPerHour() {
  const parsed = Number(process.env.REMEDIATION_MAX_PER_HOUR);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
}

function canDispatchRemediation(now) {
  const cutoff = now - ONE_HOUR_MS;
  while (remediationTimestamps.length > 0 && remediationTimestamps[0] < cutoff) {
    remediationTimestamps.shift();
  }
  return remediationTimestamps.length < getRemediationMaxPerHour();
}

function buildEnvelope({
  incidentId,
  alertKey,
  severity,
  status,
  remediable,
  title,
  suppressedCount = 0,
  context = {},
  runbookHint = "",
}) {
  return {
    incidentId,
    alertKey,
    severity,
    status,
    remediable: Boolean(remediable),
    service: logger.SERVICE_NAME,
    environment: process.env.NODE_ENV || "development",
    title,
    timestamp: new Date().toISOString(),
    suppressedCount,
    context: sanitizeAlertContext(context),
    runbookHint: runbookHint || "",
  };
}

function formatHumanWebhookPayload(envelope, format) {
  const fmt = (format || process.env.ALERT_WEBHOOK_FORMAT || "slack")
    .trim()
    .toLowerCase();

  if (fmt === "generic") {
    return envelope;
  }

  const icon =
    envelope.status === "resolved"
      ? "✅ RESOLVED"
      : envelope.severity === "WARNING"
      ? "⚠️ WARNING"
      : "🚨 CRITICAL";

  const lines = [
    `*${icon}: ${envelope.title}*`,
    `• *Incident:* \`${envelope.incidentId}\` (\`${envelope.alertKey}\`)`,
    `• *Environment:* ${envelope.environment} | *Remediable:* ${envelope.remediable}`,
  ];

  if (envelope.suppressedCount > 0) {
    lines.push(`• *Suppressed Duplicates:* ${envelope.suppressedCount}`);
  }
  if (envelope.context && Object.keys(envelope.context).length > 0) {
    lines.push(`• *Context:* \`${JSON.stringify(envelope.context)}\``);
  }
  if (envelope.runbookHint) {
    lines.push(`• *Runbook:* ${envelope.runbookHint}`);
  }

  const text = lines.join("\n");

  if (fmt === "discord") {
    const truncated =
      text.length > DISCORD_MAX_CHARS
        ? `${text.slice(0, DISCORD_MAX_CHARS - 3)}...`
        : text;
    return { content: truncated };
  }

  if (fmt === "teams") {
    // Power Automate Workflows Adaptive Card format
    return {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "TextBlock",
                text: `${icon}: ${envelope.title}`,
                weight: "Bolder",
                size: "Medium",
                wrap: true,
              },
              {
                type: "FactSet",
                facts: [
                  { title: "Incident", value: `${envelope.incidentId} (${envelope.alertKey})` },
                  { title: "Environment", value: envelope.environment },
                  { title: "Remediable", value: String(envelope.remediable) },
                  { title: "Context", value: JSON.stringify(envelope.context || {}) },
                  ...(envelope.runbookHint
                    ? [{ title: "Runbook", value: envelope.runbookHint }]
                    : []),
                ],
              },
            ],
          },
        },
      ],
    };
  }

  // slack default
  return { text };
}

async function dispatchWebhooks(envelope) {
  const deliveries = [];

  const humanUrl = process.env.ALERT_WEBHOOK_URL;
  if (humanUrl) {
    const payload = formatHumanWebhookPayload(
      envelope,
      process.env.ALERT_WEBHOOK_FORMAT
    );
    deliveries.push(
      axios
        .post(humanUrl, payload, { timeout: 5000 })
        .catch((err) => {
          logger.warn("alert_webhook_delivery_failed", {
            alertKey: envelope.alertKey,
            incidentId: envelope.incidentId,
            message: err.message,
          });
        })
    );
  }

  const remediationUrl = process.env.REMEDIATION_WEBHOOK_URL;
  if (
    remediationUrl &&
    envelope.status === "firing" &&
    envelope.remediable === true
  ) {
    const remediationSecret = process.env.REMEDIATION_WEBHOOK_SECRET;
    if (!remediationSecret) {
      logger.error("remediation_webhook_unsigned_blocked", {
        alertKey: envelope.alertKey,
        incidentId: envelope.incidentId,
      });
    } else {
      const now = Date.now();
      if (!canDispatchRemediation(now)) {
        logger.warn("remediation_webhook_rate_capped", {
          alertKey: envelope.alertKey,
          incidentId: envelope.incidentId,
          maxPerHour: getRemediationMaxPerHour(),
        });
      } else {
        remediationTimestamps.push(now);
        const rawBody = JSON.stringify(envelope);
        const timestamp = String(Math.floor(now / 1000));
        const signedPayload = `${timestamp}.${rawBody}`;
        const signature = crypto
          .createHmac("sha256", remediationSecret)
          .update(signedPayload)
          .digest("hex");
        const headers = {
          "Content-Type": "application/json",
          "X-Incident-Timestamp": timestamp,
          "X-Incident-Signature": `sha256=${signature}`,
        };

        deliveries.push(
          axios
            .post(remediationUrl, rawBody, { headers, timeout: 5000 })
            .catch((err) => {
              logger.warn("remediation_webhook_delivery_failed", {
                alertKey: envelope.alertKey,
                incidentId: envelope.incidentId,
                message: err.message,
              });
            })
        );
      }
    }
  }

  if (deliveries.length > 0) {
    await Promise.all(deliveries);
  }
}

async function sendCriticalAlert(alertKey, title, details = {}, options = {}) {
  const {
    cooldownMs = getDefaultCooldownMs(),
    severity = "CRITICAL",
    remediable = false,
    runbookHint = "",
  } = options;

  const now = Date.now();
  const prevSent = lastSentAt.get(alertKey);

  if (prevSent !== undefined && now - prevSent < cooldownMs) {
    const nextSuppressed = (suppressedCounts.get(alertKey) || 0) + 1;
    suppressedCounts.set(alertKey, nextSuppressed);
    return { sent: false, suppressed: true, suppressedCount: nextSuppressed };
  }

  const suppressedCount = suppressedCounts.get(alertKey) || 0;
  suppressedCounts.set(alertKey, 0);
  lastSentAt.set(alertKey, now);

  pruneActiveAlerts(now);
  const existing = activeAlerts.get(alertKey);
  const randSuffix = crypto.randomBytes(3).toString("hex");
  const incidentId =
    existing?.incidentId ||
    `inc_${Math.floor(now / 1000)}_${alertKey}_${randSuffix}`;

  if (existing) {
    activeAlerts.delete(alertKey);
  }
  activeAlerts.set(alertKey, {
    incidentId,
    severity,
    remediable: Boolean(remediable),
    title,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  });
  pruneActiveAlerts(now);

  const envelope = buildEnvelope({
    incidentId,
    alertKey,
    severity,
    status: "firing",
    remediable,
    title,
    suppressedCount,
    context: details,
    runbookHint,
  });

  if (severity === "WARNING") {
    logger.warn("alert_firing", { envelope });
  } else {
    logger.error("alert_firing", { envelope });
  }

  await dispatchWebhooks(envelope);
  return { sent: true, suppressed: false, envelope };
}

async function resolveAlert(alertKey, title, details = {}) {
  const active = activeAlerts.get(alertKey);
  if (!active) {
    return { sent: false, resolved: false };
  }

  activeAlerts.delete(alertKey);
  // Keep lastSentAt intact so rapid resolve + refire cannot bypass cooldown
  suppressedCounts.delete(alertKey);

  const envelope = buildEnvelope({
    incidentId: active.incidentId,
    alertKey,
    severity: "INFO",
    status: "resolved",
    remediable: active.remediable,
    title: title || `${active.title} Resolved`,
    suppressedCount: 0,
    context: details,
    runbookHint: "",
  });

  logger.info("alert_resolved", { envelope });
  await dispatchWebhooks(envelope);
  return { sent: true, resolved: true, envelope };
}

function getActiveAlerts() {
  pruneActiveAlerts();
  return Array.from(activeAlerts.entries()).map(([alertKey, info]) => ({
    alertKey,
    ...info,
  }));
}

function _resetStateForTests() {
  lastSentAt.clear();
  suppressedCounts.clear();
  activeAlerts.clear();
  remediationTimestamps.length = 0;
}

module.exports = {
  MAX_ACTIVE_ALERTS,
  ACTIVE_ALERT_TTL_MS,
  sendCriticalAlert,
  resolveAlert,
  buildEnvelope,
  sanitizeAlertContext,
  formatHumanWebhookPayload,
  getActiveAlerts,
  _resetStateForTests,
};
