const crypto = require("crypto");
const axios = require("axios");
const logger = require("../utils/logger");

const ONE_HOUR_MS = 60 * 60 * 1000;
const DISCORD_MAX_CHARS = 1950;

const lastSentAt = new Map();
const suppressedCounts = new Map();
const activeAlerts = new Map();
const remediationTimestamps = [];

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
    context: context || {},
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
  if (remediationUrl && envelope.remediable === true) {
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
      const headers = {
        "Content-Type": "application/json",
        "X-Incident-Timestamp": timestamp,
      };

      if (process.env.REMEDIATION_WEBHOOK_SECRET) {
        const signedPayload = `${timestamp}.${rawBody}`;
        const signature = crypto
          .createHmac("sha256", process.env.REMEDIATION_WEBHOOK_SECRET)
          .update(signedPayload)
          .digest("hex");
        headers["X-Incident-Signature"] = `sha256=${signature}`;
      }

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

  const existing = activeAlerts.get(alertKey);
  const incidentId =
    existing?.incidentId ||
    `inc_${Math.floor(now / 1000)}_${alertKey}`;

  activeAlerts.set(alertKey, {
    incidentId,
    severity,
    remediable: Boolean(remediable),
    title,
  });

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
  lastSentAt.delete(alertKey);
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
  sendCriticalAlert,
  resolveAlert,
  buildEnvelope,
  formatHumanWebhookPayload,
  getActiveAlerts,
  _resetStateForTests,
};
