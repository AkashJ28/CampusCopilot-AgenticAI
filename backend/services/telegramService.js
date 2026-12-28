const https = require("https");
const axios = require("axios");
const logger = require("../utils/logger");
const chatService = require("./chatService");
const channelService = require("./channelService");

const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  family: 4,
  maxSockets: 10,
});

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ECONNREFUSED",
  "EPIPE",
  "ERR_NETWORK",
]);

const TELEGRAM_MAX_MESSAGE_LEN = 4000;
const TELEGRAM_MAX_SEND_RETRIES = 2;
const TELEGRAM_MAX_RETRY_AFTER_MS = 5000;
const TELEGRAM_DEFAULT_CHAT_LIMIT = 30;
const TELEGRAM_DEFAULT_LINK_LIMIT = 10;
const TELEGRAM_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_ENTRIES = 10000;

const QUICK_COMMAND_PROMPTS = {
  "/today": "What is my class schedule for today?",
  "/next": "When and where is my next class?",
  "/cgpa": "What is my current CGPA and how many credits have I cleared?",
  "/placements": "Which recruiting companies am I eligible to apply for?",
};

function createSlidingWindowLimiter({
  windowMs = TELEGRAM_WINDOW_MS,
  getMax,
  maxEntries = RATE_LIMIT_MAX_ENTRIES,
}) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, windowMs);

  if (typeof cleanup.unref === "function") {
    cleanup.unref();
  }

  return {
    allow(key) {
      if (
        process.env.ENABLE_RATE_LIMIT === "false" &&
        process.env.NODE_ENV !== "production"
      ) {
        return true;
      }

      const max = getMax();
      const now = Date.now();
      const cutoff = now - windowMs;
      const strKey = String(key);

      let timestamps = hits.get(strKey);
      if (timestamps) {
        timestamps = timestamps.filter((ts) => ts > cutoff);
        hits.delete(strKey);
      } else {
        timestamps = [];
      }

      if (timestamps.length >= max) {
        hits.set(strKey, timestamps);
        return false;
      }

      timestamps.push(now);
      if (hits.size >= maxEntries) {
        const oldestKey = hits.keys().next().value;
        if (oldestKey !== undefined) {
          hits.delete(oldestKey);
        }
      }
      hits.set(strKey, timestamps);
      return true;
    },
    reset() {
      hits.clear();
    },
  };
}

function getPositiveIntEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const chatRateLimiter = createSlidingWindowLimiter({
  windowMs: TELEGRAM_WINDOW_MS,
  getMax: () => getPositiveIntEnv("TELEGRAM_CHAT_RATE_LIMIT", TELEGRAM_DEFAULT_CHAT_LIMIT),
});

const linkRateLimiter = createSlidingWindowLimiter({
  windowMs: TELEGRAM_WINDOW_MS,
  getMax: () => getPositiveIntEnv("TELEGRAM_LINK_RATE_LIMIT", TELEGRAM_DEFAULT_LINK_LIMIT),
});

function redactBotToken(str) {
  return String(str || "").replace(/\/bot[^/\s?#]+/gi, "/bot[REDACTED]");
}

function sanitizeTelegramError(err) {
  const status = err?.response?.status;
  const description = err?.response?.data?.description;
  const code = err?.code || err?.cause?.code;
  const nestedErrors = Array.isArray(err?.errors)
    ? err.errors
    : Array.isArray(err?.cause?.errors)
      ? err.cause.errors
      : null;

  let base = description || err?.message || "Telegram API error";
  if (!description && nestedErrors && nestedErrors.length > 0) {
    const parts = nestedErrors
      .slice(0, 4)
      .map((sub) => sub?.code || sub?.message || sub?.name || "unknown");
    base = `${base} [${parts.join(", ")}]`;
  }
  if (!description && code && !base.includes(code)) {
    base = `${code}: ${base}`;
  }

  const redacted = redactBotToken(base).slice(0, 300);
  return status ? `Telegram API HTTP ${status}: ${redacted}` : redacted;
}

function isRetryableNetworkError(err) {
  if (err?.response) return false;
  if (err?.name === "AggregateError" || err?.cause?.name === "AggregateError") {
    return true;
  }
  if (err?.code && TRANSIENT_NETWORK_CODES.has(err.code)) {
    return true;
  }
  if (err?.cause?.code && TRANSIENT_NETWORK_CODES.has(err.cause.code)) {
    return true;
  }
  // axios@1.12 converts empty-message AggregateError (Node 20 autoSelectFamily 250ms timeout) into message="Error"
  if (err?.message === "Error" && !err?.response) {
    return true;
  }
  return false;
}

function chunkText(text, maxLen = TELEGRAM_MAX_MESSAGE_LEN) {
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : TELEGRAM_MAX_MESSAGE_LEN;
  const str = String(text || "");
  if (!str) return [""];
  // Split by Unicode code points so UTF-16 surrogate pairs (e.g., emojis) are never split
  const codePoints = Array.from(str);
  if (codePoints.length <= limit) return [str];
  const chunks = [];
  for (let i = 0; i < codePoints.length; i += limit) {
    chunks.push(codePoints.slice(i, i + limit).join(""));
  }
  return chunks;
}

function parseCommand(rawText) {
  if (!rawText || !rawText.startsWith("/")) {
    return { command: null, argsText: "", rawArgs: [] };
  }
  const firstSpaceIdx = rawText.search(/\s/);
  const head = firstSpaceIdx === -1 ? rawText : rawText.slice(0, firstSpaceIdx);
  const argsText = firstSpaceIdx === -1 ? "" : rawText.slice(firstSpaceIdx).trim();
  const command = head.split("@")[0].toLowerCase();
  const rawArgs = argsText ? argsText.split(/\s+/) : [];
  return { command, argsText, rawArgs };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryAfterMs(err) {
  const paramRetry = Number(err?.response?.data?.parameters?.retry_after);
  if (Number.isFinite(paramRetry) && paramRetry > 0) {
    return Math.min(paramRetry * 1000, TELEGRAM_MAX_RETRY_AFTER_MS);
  }
  const headerRetry = Number(err?.response?.headers?.["retry-after"]);
  if (Number.isFinite(headerRetry) && headerRetry > 0) {
    return Math.min(headerRetry * 1000, TELEGRAM_MAX_RETRY_AFTER_MS);
  }
  return 1000;
}

async function sendTelegramMessage(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    logger.warn("telegram_bot_token_missing", { chatId: String(chatId) });
    return;
  }

  if (typeof text !== "string" || !text.trim()) {
    logger.warn("telegram_empty_outbound_skipped", { chatId: String(chatId) });
    return;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const parts = chunkText(text);
  for (const part of parts) {
    let attempt = 0;
    while (true) {
      try {
        await axios.post(
          url,
          { chat_id: chatId, text: part },
          { timeout: 10000, httpsAgent: telegramHttpsAgent }
        );
        break;
      } catch (err) {
        const status = err?.response?.status;
        if (status === 429 && attempt < TELEGRAM_MAX_SEND_RETRIES) {
          attempt += 1;
          const waitMs = getRetryAfterMs(err);
          logger.warn("telegram_send_rate_limited", {
            chatId: String(chatId),
            attempt,
            waitMs,
          });
          await sleep(waitMs);
          continue;
        }
        if (isRetryableNetworkError(err) && attempt < TELEGRAM_MAX_SEND_RETRIES) {
          attempt += 1;
          const waitMs = 300 * attempt;
          logger.warn("telegram_send_network_retry", {
            chatId: String(chatId),
            attempt,
            waitMs,
            detail: sanitizeTelegramError(err),
          });
          await sleep(waitMs);
          continue;
        }
        throw new Error(sanitizeTelegramError(err));
      }
    }
  }
}

async function tryDeleteMessage(chatId, messageId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !messageId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${token}/deleteMessage`,
      { chat_id: chatId, message_id: messageId },
      { timeout: 5000, httpsAgent: telegramHttpsAgent }
    );
  } catch (err) {
    logger.warn("telegram_delete_message_failed", {
      chatId: String(chatId),
      messageId,
      detail: sanitizeTelegramError(err),
    });
  }
}

function buildHelpText() {
  return [
    "Campus Copilot — Telegram Commands",
    "",
    "Account:",
    "To link your account, open the Campus Copilot web app, click 'Connect Telegram' (Link Account), and open the one-time link (/start <token>).",
    "/whoami — Show your linked campus profile",
    "/unlink — Unlink your account",
    "",
    "Quick Questions:",
    "/today — Today's class schedule",
    "/next — Next upcoming class",
    "/cgpa — Current CGPA & credits",
    "/placements — Eligible recruiters",
    "",
    "Or just ask anything in plain English!",
  ].join("\n");
}

function buildUnlinkedText() {
  return [
    "Your Telegram isn't linked to a Campus Copilot account yet.",
    "",
    "For your security, please link using a one-time token from the web app:",
    "1. Sign in to the Campus Copilot web app",
    "2. Click 'Link Account' / 'Connect Telegram'",
    "3. Open the generated link (or send /start <token> in this private chat)",
    "",
    "Never share your campus password in Telegram.",
  ].join("\n");
}

function buildLinkDisabledText() {
  return [
    "Password-based /link has been disabled to protect your campus account.",
    "",
    "Please generate a one-time link from the Campus Copilot web app ('Link Account' / 'Connect Telegram') and send /start <token> in this private chat.",
  ].join("\n");
}

async function handleTelegramUpdate(
  update,
  { requestId, sendReply = sendTelegramMessage, deleteMsg = tryDeleteMessage } = {}
) {
  const msg = update?.message;
  if (!msg || !msg.chat?.id) {
    return { handled: false, reason: "no_message" };
  }

  const chatId = String(msg.chat.id);
  const chatType = msg.chat?.type;
  const rawText = typeof msg.text === "string" ? msg.text.trim() : "";

  // Enforce private 1-on-1 chats only; never read/write UserChannels for non-private chats
  if (chatType !== "private") {
    logger.warn("telegram_non_private_chat_rejected", {
      requestId,
      chatType: chatType || "unknown",
      chatId,
    });
    if ((chatType === "group" || chatType === "supergroup") && rawText.startsWith("/")) {
      await Promise.resolve(
        sendReply(
          chatId,
          "For your privacy and security, Campus Copilot only works in private 1-on-1 chats. Please message me directly."
        )
      ).catch(() => {});
    }
    return { handled: true, action: "non_private_ignored" };
  }

  if (!msg.from?.id) {
    logger.warn("telegram_missing_sender_id", { requestId, chatId });
    return { handled: false, reason: "missing_sender_id" };
  }

  // Bind strictly to immutable msg.from.id; username is informational only
  const fromId = String(msg.from.id);
  const username = typeof msg.from?.username === "string" ? msg.from.username : null;

  if (!rawText) {
    await sendReply(chatId, "Please send a text message or /help.");
    return { handled: true, action: "non_text" };
  }

  const { command, argsText, rawArgs } = parseCommand(rawText);

  // Block plaintext password /link command in ANY case or @BotUsername form before touching LLM
  if (command === "/link") {
    if (rawArgs.length > 0 && msg.message_id) {
      await Promise.resolve(deleteMsg(chatId, msg.message_id)).catch(() => {});
    }
    logger.warn("telegram_plaintext_link_blocked", {
      requestId,
      fromId,
      hadArgs: rawArgs.length > 0,
    });
    await sendReply(chatId, buildLinkDisabledText());
    return { handled: true, action: "link_disabled" };
  }

  // /start [optional_token]
  if (command === "/start") {
    const token = argsText;
    if (token) {
      if (!linkRateLimiter.allow(fromId)) {
        logger.warn("telegram_link_rate_limited", { requestId, fromId });
        await sendReply(
          chatId,
          "Too many link attempts. Please wait a few minutes and try again."
        );
        return { handled: true, action: "start_rate_limited" };
      }

      if (sendReply === sendTelegramMessage && !process.env.TELEGRAM_BOT_TOKEN) {
        logger.error("telegram_link_refused_missing_bot_token", { requestId, fromId });
        return { handled: false, reason: "bot_token_missing" };
      }

      const linkRes = await channelService.consumeLinkToken(
        "telegram",
        token,
        fromId,
        username,
        { requestId }
      );
      if (!linkRes.ok) {
        logger.warn("telegram_start_invalid", {
          requestId,
          fromId,
          reason: linkRes.reason,
        });
        await sendReply(
          chatId,
          "That link token is invalid or expired. Please generate a new one from the Campus Copilot web app ('Link Account')."
        );
        return { handled: true, action: "start_token_invalid" };
      }

      logger.info("telegram_start_linked", {
        requestId,
        fromId,
        userId: linkRes.user.userId,
      });
      await sendReply(
        chatId,
        `Linked! Welcome, ${linkRes.user.name} (${linkRes.user.role}).\n\nAsk me anything about your schedule, grades, or placements—or type /help.`
      );
      return { handled: true, action: "start_linked" };
    }

    const existing = await channelService.resolveUserIdentity("telegram", fromId);
    if (existing) {
      await sendReply(
        chatId,
        `Welcome back, ${existing.name} (${existing.role})! Ask me anything or type /help.`
      );
      return { handled: true, action: "start_existing" };
    }

    await sendReply(chatId, buildUnlinkedText());
    return { handled: true, action: "start_unlinked" };
  }

  // /help
  if (command === "/help") {
    await sendReply(chatId, buildHelpText());
    return { handled: true, action: "help" };
  }

  // /unlink
  if (command === "/unlink") {
    const removed = await channelService.unlinkChannel("telegram", fromId, {
      requestId,
    });
    logger.info("telegram_unlink", { requestId, fromId, removed });
    await sendReply(
      chatId,
      removed
        ? "Your Campus Copilot account has been unlinked from this Telegram account."
        : "No linked account was found for this Telegram account."
    );
    return { handled: true, action: "unlink", removed };
  }

  // Resolve identity for all remaining commands and natural-language queries
  const user = await channelService.resolveUserIdentity("telegram", fromId);
  if (!user) {
    await sendReply(chatId, buildUnlinkedText());
    return { handled: true, action: "unauthenticated" };
  }

  if (command === "/whoami") {
    await sendReply(
      chatId,
      `Linked as: ${user.name}\nRole: ${user.role}\nEmail: ${user.email}`
    );
    return { handled: true, action: "whoami" };
  }

  if (!chatRateLimiter.allow(fromId)) {
    logger.warn("telegram_chat_rate_limited", {
      requestId,
      fromId,
      userId: user.userId,
    });
    await sendReply(
      chatId,
      "You're sending questions too quickly. Please wait a few minutes and try again."
    );
    return { handled: true, action: "chat_rate_limited" };
  }

  const normalizedQuery =
    (command && QUICK_COMMAND_PROMPTS[command]) || rawText;

  const result = await chatService.askAgent({
    user,
    message: normalizedQuery,
    requestId,
  });

  if (!result || !result.ok) {
    await sendReply(
      chatId,
      result?.error || "Sorry, I couldn't process that right now."
    );
    return { handled: true, action: "agent_error", statusCode: result?.statusCode };
  }

  const replyText = typeof result.reply === "string" ? result.reply.trim() : "";
  if (!replyText) {
    logger.error("telegram_empty_agent_reply", {
      requestId,
      fromId,
      userId: user.userId,
    });
    await sendReply(
      chatId,
      "Sorry, I received an empty response. Please try asking again in a moment."
    );
    return { handled: true, action: "agent_empty_reply" };
  }

  await sendReply(chatId, result.reply);
  return { handled: true, action: "agent_reply" };
}

function _resetRateLimitersForTests() {
  chatRateLimiter.reset();
  linkRateLimiter.reset();
}

module.exports = {
  handleTelegramUpdate,
  sendTelegramMessage,
  chunkText,
  parseCommand,
  sanitizeTelegramError,
  isRetryableNetworkError,
  _resetRateLimitersForTests,
};
