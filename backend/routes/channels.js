const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const channelService = require("../services/channelService");
const telegramService = require("../services/telegramService");
const logger = require("../utils/logger");

function verifyTelegramSecret(req) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) return true;
  const provided = String(
    req.header("X-Telegram-Bot-Api-Secret-Token") || ""
  );
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Generate a one-time deep-link token for the logged-in web user
router.post("/link-token", authMiddleware, async (req, res) => {
  const platform = String(req.body?.platform || "telegram").toLowerCase();
  if (!channelService.SUPPORTED_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: "Unsupported platform." });
  }

  try {
    const { token, expiresAt } = await channelService.createLinkToken(
      req.user.userId,
      platform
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

// Public Telegram Bot API webhook
router.post("/telegram/webhook", async (req, res) => {
  if (!verifyTelegramSecret(req)) {
    return res.status(401).json({ error: "Invalid webhook secret." });
  }

  try {
    const outcome = await telegramService.handleTelegramUpdate(req.body, {
      requestId: req.requestId,
    });
    return res.status(200).json({ ok: true, ...outcome });
  } catch (err) {
    logger.error("telegram_webhook_error", {
      requestId: req.requestId,
      message: err.message,
    });
    // Return 200 to prevent Telegram from infinitely retrying on transient errors
    return res.status(200).json({ ok: false });
  }
});

module.exports = router;
