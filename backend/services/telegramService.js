const axios = require("axios");
const logger = require("../utils/logger");
const chatService = require("./chatService");
const channelService = require("./channelService");

const TELEGRAM_MAX_MESSAGE_LEN = 4000;

const QUICK_COMMAND_PROMPTS = {
  "/today": "What is my class schedule for today?",
  "/next": "When and where is my next class?",
  "/cgpa": "What is my current CGPA and how many credits have I cleared?",
  "/placements": "Which recruiting companies am I eligible to apply for?",
};

function chunkText(text, maxLen = TELEGRAM_MAX_MESSAGE_LEN) {
  const str = String(text || "");
  if (str.length <= maxLen) return [str];
  const chunks = [];
  for (let i = 0; i < str.length; i += maxLen) {
    chunks.push(str.slice(i, i + maxLen));
  }
  return chunks;
}

async function sendTelegramMessage(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    logger.warn("telegram_bot_token_missing", { chatId });
    return;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const parts = chunkText(text);
  for (const part of parts) {
    await axios.post(
      url,
      { chat_id: chatId, text: part },
      { timeout: 10000 }
    );
  }
}

async function tryDeleteMessage(chatId, messageId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !messageId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${token}/deleteMessage`,
      { chat_id: chatId, message_id: messageId },
      { timeout: 5000 }
    );
  } catch {
    // Non-fatal: bot may lack permission in some contexts
  }
}

function buildHelpText() {
  return [
    "Campus Copilot — Telegram Commands",
    "",
    "Account:",
    "/link <email> <password> — Link your campus account",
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
    "Link right here with:",
    "/link <your-campus-email> <password>",
    "",
    "Or open the Campus Copilot web app and click 'Connect Telegram'.",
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
  const username = msg.from?.username || msg.chat?.username || null;
  const rawText = typeof msg.text === "string" ? msg.text.trim() : "";

  if (!rawText) {
    await sendReply(chatId, "Please send a text message or /help.");
    return { handled: true, action: "non_text" };
  }

  // /start [optional_token]
  if (rawText === "/start" || rawText.startsWith("/start ")) {
    const token = rawText.slice("/start".length).trim();
    if (token) {
      const linkRes = await channelService.consumeLinkToken(
        "telegram",
        token,
        chatId,
        username
      );
      if (!linkRes.ok) {
        await sendReply(
          chatId,
          "That link token is invalid or expired. Please generate a new one from the web app or use /link <email> <password>."
        );
        return { handled: true, action: "start_token_invalid" };
      }

      await sendReply(
        chatId,
        `Linked! Welcome, ${linkRes.user.name} (${linkRes.user.role}).\n\nAsk me anything about your schedule, grades, or placements—or type /help.`
      );
      return { handled: true, action: "start_linked", userId: linkRes.user.userId };
    }

    const existing = await channelService.resolveUserIdentity("telegram", chatId);
    if (existing) {
      await sendReply(
        chatId,
        `Welcome back, ${existing.name} (${existing.role})! Ask me anything or type /help.`
      );
      return { handled: true, action: "start_existing", userId: existing.userId };
    }

    await sendReply(chatId, buildUnlinkedText());
    return { handled: true, action: "start_unlinked" };
  }

  // /help
  if (rawText === "/help") {
    await sendReply(chatId, buildHelpText());
    return { handled: true, action: "help" };
  }

  // /link <email> <password>
  if (rawText === "/link" || rawText.startsWith("/link ")) {
    const parts = rawText.split(/\s+/);
    if (parts.length < 3) {
      await sendReply(chatId, "Usage: /link <campus-email> <password>");
      return { handled: true, action: "link_usage" };
    }
    const email = parts[1];
    const password = parts.slice(2).join(" ");

    // Best-effort removal of plaintext password from chat history
    await deleteMsg(chatId, msg.message_id);

    const linkRes = await channelService.linkByCredentials(
      "telegram",
      email,
      password,
      chatId,
      username
    );

    if (!linkRes.ok) {
      const errMsg =
        linkRes.reason === "account_inactive"
          ? "Your campus account is inactive."
          : "Invalid campus email or password.";
      await sendReply(chatId, errMsg);
      return { handled: true, action: "link_failed" };
    }

    await sendReply(
      chatId,
      `Account linked! Welcome, ${linkRes.user.name} (${linkRes.user.role}).\nTry /today, /next, /cgpa, or ask a question.`
    );
    return { handled: true, action: "link_success", userId: linkRes.user.userId };
  }

  // /unlink
  if (rawText === "/unlink") {
    const removed = await channelService.unlinkChannel("telegram", chatId);
    await sendReply(
      chatId,
      removed
        ? "Your Campus Copilot account has been unlinked from this Telegram chat."
        : "No linked account was found for this chat."
    );
    return { handled: true, action: "unlink", removed };
  }

  // Resolve identity for all remaining commands and natural-language queries
  const user = await channelService.resolveUserIdentity("telegram", chatId);
  if (!user) {
    await sendReply(chatId, buildUnlinkedText());
    return { handled: true, action: "unauthenticated" };
  }

  if (rawText === "/whoami") {
    await sendReply(
      chatId,
      `Linked as: ${user.name}\nRole: ${user.role}\nEmail: ${user.email}`
    );
    return { handled: true, action: "whoami", userId: user.userId };
  }

  const normalizedQuery =
    QUICK_COMMAND_PROMPTS[rawText.toLowerCase()] || rawText;

  const result = await chatService.askAgent({
    user,
    message: normalizedQuery,
    requestId,
  });

  if (!result.ok) {
    await sendReply(
      chatId,
      result.error || "Sorry, I couldn't process that right now."
    );
    return { handled: true, action: "agent_error", statusCode: result.statusCode };
  }

  await sendReply(chatId, result.reply);
  return { handled: true, action: "agent_reply", userId: user.userId };
}

module.exports = {
  handleTelegramUpdate,
  sendTelegramMessage,
  chunkText,
};
