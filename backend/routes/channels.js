const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const { createRateLimiter } = require("../middleware/rateLimiter");
const channelService = require("../services/channelService");
const telegramService = require("../services/telegramService");
const logger = require("../utils/logger");

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_QUEUE_SIZE = 50;

function getPositiveIntEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const linkTokenLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: getPositiveIntEnv("CHANNEL_LINK_TOKEN_RATE_LIMIT", 10),
  message: "Too many link token requests. Please try again later.",
  keyGenerator: (req) =>
    req.user?.userId ? `user:${req.user.userId}` : req.ip || req.socket?.remoteAddress || "unknown",
});

const unlinkLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: getPositiveIntEnv("CHANNEL_UNLINK_RATE_LIMIT", 20),
  message: "Too many unlink requests. Please try again later.",
  keyGenerator: (req) =>
    req.user?.userId ? `user:${req.user.userId}` : req.ip || req.socket?.remoteAddress || "unknown",
});

const webhookLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: getPositiveIntEnv("TELEGRAM_WEBHOOK_RATE_LIMIT", 300),
  message: "Too many webhook requests.",
  keyGenerator: (req) => req.ip || req.socket?.remoteAddress || "unknown",
});

function verifyTelegramSecret(req) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) {
    return process.env.NODE_ENV === "test";
  }
  const provided = req.header("X-Telegram-Bot-Api-Secret-Token");
  if (typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isValidUpdateId(updateId) {
  if (typeof updateId === "number") {
    return Number.isSafeInteger(updateId) && updateId >= 0;
  }
  if (typeof updateId === "string") {
    return /^\d+$/.test(updateId);
  }
  return false;
}

// Bounded in-process async queue for Telegram webhook updates
const webhookQueue = [];
let activeWebhookWorkers = 0;
let idleResolvers = [];

function notifyIdleIfEmpty() {
  if (activeWebhookWorkers === 0 && webhookQueue.length === 0 && idleResolvers.length > 0) {
    const resolvers = idleResolvers;
    idleResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

async function sendFallbackIfPrivate(update, text) {
  const msg = update?.message;
  if (msg?.chat?.type === "private" && msg.chat?.id) {
    try {
      await telegramService.sendTelegramMessage(String(msg.chat.id), text);
    } catch (replyErr) {
      logger.warn("telegram_webhook_fallback_reply_failed", {
        message: telegramService.sanitizeTelegramError(replyErr),
      });
    }
  }
}

function processWebhookJob(job) {
  activeWebhookWorkers += 1;
  Promise.resolve()
    .then(() =>
      telegramService.handleTelegramUpdate(job.update, {
        requestId: job.requestId,
      })
    )
    .catch(async (err) => {
      logger.error("telegram_webhook_async_error", {
        requestId: job.requestId,
        message: telegramService.sanitizeTelegramError(err),
      });
      await sendFallbackIfPrivate(
        job.update,
        "Sorry, something went wrong while processing your message. Please try again shortly."
      );
    })
    .finally(() => {
      activeWebhookWorkers -= 1;
      pumpWebhookQueue();
      notifyIdleIfEmpty();
    });
}

function pumpWebhookQueue() {
  const maxConcurrency = getPositiveIntEnv(
    "TELEGRAM_WEBHOOK_MAX_CONCURRENCY",
    DEFAULT_MAX_CONCURRENCY
  );
  while (activeWebhookWorkers < maxConcurrency && webhookQueue.length > 0) {
    const nextJob = webhookQueue.shift();
    processWebhookJob(nextJob);
  }
}

function enqueueWebhookUpdate(update, { requestId }) {
  const maxConcurrency = getPositiveIntEnv(
    "TELEGRAM_WEBHOOK_MAX_CONCURRENCY",
    DEFAULT_MAX_CONCURRENCY
  );
  const maxQueueSize = getPositiveIntEnv(
    "TELEGRAM_WEBHOOK_MAX_QUEUE_SIZE",
    DEFAULT_MAX_QUEUE_SIZE
  );

  if (activeWebhookWorkers < maxConcurrency) {
    processWebhookJob({ update, requestId });
    return true;
  }

  if (webhookQueue.length < maxQueueSize) {
    webhookQueue.push({ update, requestId });
    return true;
  }

  logger.warn("telegram_webhook_queue_full", {
    requestId,
    activeWebhookWorkers,
    queueLength: webhookQueue.length,
    maxQueueSize,
  });
  sendFallbackIfPrivate(
    update,
    "I'm currently busy handling other requests. Please try again in a moment."
  ).catch(() => {});
  return false;
}

function waitForPendingUpdates(timeoutMs) {
  if (activeWebhookWorkers === 0 && webhookQueue.length === 0) {
    return Promise.resolve();
  }
  const idlePromise = new Promise((resolve) => {
    idleResolvers.push(resolve);
  });
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Promise.race([
      idlePromise,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  }
  return idlePromise;
}

// Generate a one-time deep-link token for the logged-in web user
router.post("/link-token", authMiddleware, linkTokenLimiter, async (req, res) => {
  const platform = String(req.body?.platform || "telegram").toLowerCase();
  if (!channelService.SUPPORTED_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: "Unsupported platform." });
  }

  try {
    const { token, expiresAt } = await channelService.createLinkToken(
      req.user.userId,
      platform,
      10,
      { requestId: req.requestId }
    );

    const botUsername = (process.env.TELEGRAM_BOT_USERNAME || "").replace(
      /^@/,
      ""
    );
    const deepLink =
      platform === "telegram" && botUsername
        ? `https://t.me/${botUsername}?start=${token}`
        : null;

    return res.json({ platform, token, expiresAt, deepLink });
  } catch (err) {
    logger.error("channel_link_token_error", {
      requestId: req.requestId,
      userId: req.user.userId,
      message: err.message,
    });
    return res.status(500).json({ error: "Failed to generate link token." });
  }
});

// List linked channels for the logged-in web user
router.get("/linked", authMiddleware, async (req, res) => {
  try {
    const channels = await channelService.getLinkedChannelsForUser(
      req.user.userId
    );
    return res.json({ channels });
  } catch (err) {
    logger.error("channel_linked_list_error", {
      requestId: req.requestId,
      userId: req.user.userId,
      message: err.message,
    });
    return res.status(500).json({ error: "Failed to load linked channels." });
  }
});

// Unlink a channel for the logged-in web user
router.delete("/linked/:platform", authMiddleware, unlinkLimiter, async (req, res) => {
  const platform = String(req.params.platform || "").toLowerCase();
  if (!channelService.SUPPORTED_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: "Unsupported platform." });
  }

  try {
    const removedCount = await channelService.unlinkChannelByUserAndPlatform(
      req.user.userId,
      platform,
      { requestId: req.requestId }
    );
    if (removedCount === 0) {
      return res.status(404).json({ error: "No linked channel found for this platform." });
    }
    return res.status(200).json({ ok: true, platform, unlinked: true });
  } catch (err) {
    logger.error("channel_unlink_error", {
      requestId: req.requestId,
      userId: req.user.userId,
      platform,
      message: err.message,
    });
    return res.status(500).json({ error: "Failed to unlink channel." });
  }
});

// Public Telegram Bot API webhook
router.post("/telegram/webhook", webhookLimiter, async (req, res) => {
  if (!verifyTelegramSecret(req)) {
    const secretConfigured = Boolean(process.env.TELEGRAM_WEBHOOK_SECRET);
    const statusCode = secretConfigured ? 401 : 503;
    logger.warn("telegram_webhook_auth_failed", {
      requestId: req.requestId,
      reason: secretConfigured ? "invalid_secret" : "secret_unconfigured",
    });
    return res.status(statusCode).json({
      error: secretConfigured
        ? "Invalid webhook secret."
        : "Webhook authentication is not configured.",
    });
  }

  const updateId = req.body?.update_id;
  if (!isValidUpdateId(updateId)) {
    logger.warn("telegram_webhook_invalid_update_id", {
      requestId: req.requestId,
    });
    return res.status(400).json({ error: "Invalid update_id." });
  }

  let claimed = false;
  try {
    claimed = await channelService.claimWebhookUpdate("telegram", updateId);
  } catch (err) {
    logger.error("telegram_webhook_dedup_error", {
      requestId: req.requestId,
      updateId: String(updateId),
      message: err.message,
    });
    return res.status(503).json({ error: "Temporarily unavailable." });
  }

  if (!claimed) {
    logger.info("webhook_duplicate_skipped", {
      requestId: req.requestId,
      platform: "telegram",
      updateId: String(updateId),
    });
    return res.status(200).json({ ok: true });
  }

  enqueueWebhookUpdate(req.body, { requestId: req.requestId });
  return res.status(200).json({ ok: true });
});

router.verifyTelegramSecret = verifyTelegramSecret;
router.waitForPendingUpdates = waitForPendingUpdates;
router.drainQueue = waitForPendingUpdates;

module.exports = router;
