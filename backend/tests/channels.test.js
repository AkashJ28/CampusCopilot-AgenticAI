const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

const channelService = require("../services/channelService");
const chatService = require("../services/chatService");
const telegramService = require("../services/telegramService");

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("telegramService: unlinked user receives onboarding instructions", async () => {
  const origResolve = channelService.resolveUserIdentity;
  channelService.resolveUserIdentity = async () => null;

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      { message: { chat: { id: 1001 }, from: { username: "priya" }, text: "When is my next class?" } },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(outcome.action, "unauthenticated");
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /\/link/);
  } finally {
    channelService.resolveUserIdentity = origResolve;
  }
});

test("telegramService: /start <token> links account and welcomes user", async () => {
  const origConsume = channelService.consumeLinkToken;
  channelService.consumeLinkToken = async (platform, token, chatId) => {
    assert.equal(platform, "telegram");
    assert.equal(token, "tok_abc123");
    assert.equal(chatId, "2002");
    return {
      ok: true,
      user: { userId: 1, role: "Student", name: "Priya Sharma", studentId: 1 },
    };
  };

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      { message: { chat: { id: 2002 }, from: { username: "priya_tg" }, text: "/start tok_abc123" } },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(outcome.action, "start_linked");
    assert.equal(outcome.userId, 1);
    assert.match(replies[0].text, /Priya Sharma/);
  } finally {
    channelService.consumeLinkToken = origConsume;
  }
});

test("telegramService: /link deletes password message and links credentials", async () => {
  const origLink = channelService.linkByCredentials;
  channelService.linkByCredentials = async (platform, email, password, chatId) => {
    assert.equal(platform, "telegram");
    assert.equal(email, "cs22001@student.uni.edu");
    assert.equal(password, "secret123");
    assert.equal(chatId, "3003");
    return {
      ok: true,
      user: { userId: 1, role: "Student", name: "Priya Sharma" },
    };
  };

  const replies = [];
  const deleted = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      {
        message: {
          message_id: 77,
          chat: { id: 3003 },
          from: { username: "priya" },
          text: "/link cs22001@student.uni.edu secret123",
        },
      },
      {
        sendReply: async (chatId, text) => replies.push({ chatId, text }),
        deleteMsg: async (chatId, msgId) => deleted.push({ chatId, msgId }),
      }
    );
    assert.equal(outcome.action, "link_success");
    assert.deepEqual(deleted, [{ chatId: "3003", msgId: 77 }]);
    assert.match(replies[0].text, /Account linked/);
  } finally {
    channelService.linkByCredentials = origLink;
  }
});

test("telegramService: /today and natural queries forward user_identity to chatService", async () => {
  const origResolve = channelService.resolveUserIdentity;
  const origAsk = chatService.askAgent;

  const mockUser = {
    userId: 1,
    role: "Student",
    studentId: 1,
    professorId: null,
    name: "Priya Sharma",
    email: "cs22001@student.uni.edu",
  };
  channelService.resolveUserIdentity = async () => mockUser;

  const forwarded = [];
  chatService.askAgent = async ({ user, message, requestId }) => {
    forwarded.push({ user, message, requestId });
    return { ok: true, reply: "Data Structures at 10:00 AM in Room 302." };
  };

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      { message: { chat: { id: 4004 }, text: "/today" } },
      {
        requestId: "req_tg_1",
        sendReply: async (chatId, text) => replies.push({ chatId, text }),
      }
    );
    assert.equal(outcome.action, "agent_reply");
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].user.studentId, 1);
    assert.equal(forwarded[0].requestId, "req_tg_1");
    assert.match(forwarded[0].message, /schedule for today/i);
    assert.equal(replies[0].text, "Data Structures at 10:00 AM in Room 302.");
  } finally {
    channelService.resolveUserIdentity = origResolve;
    chatService.askAgent = origAsk;
  }
});

test("telegramService: /unlink deactivates channel binding", async () => {
  const origUnlink = channelService.unlinkChannel;
  channelService.unlinkChannel = async () => true;

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      { message: { chat: { id: 5005 }, text: "/unlink" } },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(outcome.action, "unlink");
    assert.equal(outcome.removed, true);
    assert.match(replies[0].text, /unlinked/i);
  } finally {
    channelService.unlinkChannel = origUnlink;
  }
});

test("channels routes: webhook secret check and JWT link-token endpoint", async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
  process.env.TELEGRAM_WEBHOOK_SECRET = "tg-secret-xyz";
  process.env.TELEGRAM_BOT_USERNAME = "CampusCopilotTestBot";

  const origCreateToken = channelService.createLinkToken;
  const origHandleUpdate = telegramService.handleTelegramUpdate;

  channelService.createLinkToken = async (userId, platform) => ({
    token: `tok_for_${userId}_${platform}`,
    expiresAt: "2026-12-23T12:30:00.000Z",
  });
  telegramService.handleTelegramUpdate = async () => ({
    handled: true,
    action: "help",
  });

  const app = require("../index");
  const { server, baseUrl } = await startServer(app);

  try {
    // 1. Webhook rejects missing/wrong secret
    const badWebhook = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: { chat: { id: 1 }, text: "/help" } }),
    });
    assert.equal(badWebhook.status, 401);

    // 2. Webhook accepts valid secret
    const goodWebhook = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret-xyz",
      },
      body: JSON.stringify({ message: { chat: { id: 1 }, text: "/help" } }),
    });
    assert.equal(goodWebhook.status, 200);
    const webhookJson = await goodWebhook.json();
    assert.equal(webhookJson.ok, true);
    assert.equal(webhookJson.action, "help");

    // 3. link-token requires JWT
    const unauthLink = await fetch(`${baseUrl}/api/channels/link-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "telegram" }),
    });
    assert.equal(unauthLink.status, 401);

    // 4. link-token returns deepLink with valid JWT
    const jwtToken = jwt.sign(
      { userId: 42, role: "Student" },
      process.env.JWT_SECRET
    );
    const authLink = await fetch(`${baseUrl}/api/channels/link-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwtToken}`,
      },
      body: JSON.stringify({ platform: "telegram" }),
    });
    assert.equal(authLink.status, 200);
    const linkJson = await authLink.json();
    assert.equal(
      linkJson.deepLink,
      "https://t.me/CampusCopilotTestBot?start=tok_for_42_telegram"
    );
  } finally {
    channelService.createLinkToken = origCreateToken;
    telegramService.handleTelegramUpdate = origHandleUpdate;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    delete process.env.TELEGRAM_BOT_USERNAME;
    server.close();
  }
});
