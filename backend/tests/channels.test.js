const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

const pool = require("../db");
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

function makePrivateMessage({ chatId = 1001, fromId = 9001, username = "priya", text, messageId = 1 } = {}) {
  return {
    update_id: 1,
    message: {
      message_id: messageId,
      chat: { id: chatId, type: "private" },
      from: { id: fromId, username },
      text,
    },
  };
}

test("telegramService: unlinked user receives deep-link instructions (no password prompt)", async () => {
  telegramService._resetRateLimitersForTests();
  const origResolve = channelService.resolveUserIdentity;
  channelService.resolveUserIdentity = async (platform, externalUserId) => {
    assert.equal(platform, "telegram");
    assert.equal(externalUserId, "9001");
    return null;
  };

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 1001, fromId: 9001, text: "When is my next class?" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(outcome.action, "unauthenticated");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].chatId, "1001");
    assert.match(replies[0].text, /\/start <token>/);
    assert.doesNotMatch(replies[0].text, /\/link <your-campus-email>/i);
  } finally {
    channelService.resolveUserIdentity = origResolve;
  }
});

test("telegramService (C7): group/supergroup chats are rejected without touching accounts or LLM", async () => {
  telegramService._resetRateLimitersForTests();
  const origConsume = channelService.consumeLinkToken;
  const origResolve = channelService.resolveUserIdentity;
  const origUnlink = channelService.unlinkChannel;
  const origAsk = chatService.askAgent;

  channelService.consumeLinkToken = async () => {
    throw new Error("consumeLinkToken must not be called for non-private chat");
  };
  channelService.resolveUserIdentity = async () => {
    throw new Error("resolveUserIdentity must not be called for non-private chat");
  };
  channelService.unlinkChannel = async () => {
    throw new Error("unlinkChannel must not be called for non-private chat");
  };
  chatService.askAgent = async () => {
    throw new Error("askAgent must not be called for non-private chat");
  };

  const replies = [];
  try {
    // Group command gets polite notice, no account access
    const groupCmd = await telegramService.handleTelegramUpdate(
      {
        update_id: 10,
        message: {
          chat: { id: -100555, type: "group" },
          from: { id: 9001, username: "attacker" },
          text: "/start tok_abc",
        },
      },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(groupCmd.action, "non_private_ignored");
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /private 1-on-1/i);

    // Supergroup plain message is silently ignored
    const superMsg = await telegramService.handleTelegramUpdate(
      {
        update_id: 11,
        message: {
          chat: { id: -100666, type: "supergroup" },
          from: { id: 9001, username: "member" },
          text: "Show my grades",
        },
      },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(superMsg.action, "non_private_ignored");
    assert.equal(replies.length, 1);

    // Missing from.id is rejected even in private chat
    const missingFrom = await telegramService.handleTelegramUpdate(
      {
        update_id: 12,
        message: {
          chat: { id: 2002, type: "private" },
          text: "/whoami",
        },
      },
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(missingFrom.handled, false);
    assert.equal(missingFrom.reason, "missing_sender_id");
  } finally {
    channelService.consumeLinkToken = origConsume;
    channelService.resolveUserIdentity = origResolve;
    channelService.unlinkChannel = origUnlink;
    chatService.askAgent = origAsk;
  }
});

test("telegramService (C7): private chat binds String(msg.from.id) distinct from msg.chat.id", async () => {
  telegramService._resetRateLimitersForTests();
  const origConsume = channelService.consumeLinkToken;
  const origResolve = channelService.resolveUserIdentity;
  const origUnlink = channelService.unlinkChannel;

  const seenIds = [];
  channelService.consumeLinkToken = async (platform, token, externalUserId) => {
    seenIds.push({ op: "consume", platform, token, externalUserId });
    return {
      ok: true,
      user: { userId: 1, role: "Student", name: "Priya Sharma", studentId: 1 },
    };
  };
  channelService.resolveUserIdentity = async (platform, externalUserId) => {
    seenIds.push({ op: "resolve", platform, externalUserId });
    return { userId: 1, role: "Student", name: "Priya Sharma", email: "cs22001@student.uni.edu" };
  };
  channelService.unlinkChannel = async (platform, externalUserId) => {
    seenIds.push({ op: "unlink", platform, externalUserId });
    return true;
  };

  const replies = [];
  try {
    const startOutcome = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 2002, fromId: 777888, username: "priya_tg", text: "/start tok_abc123" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(startOutcome.action, "start_linked");
    assert.equal("userId" in startOutcome, false);
    assert.equal(replies[0].chatId, "2002");

    await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 2003, fromId: 777888, username: "renamed_tg", text: "/whoami@CampusBot" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(replies[1].chatId, "2003");
    assert.match(replies[1].text, /Priya Sharma/);

    await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 2004, fromId: 777888, text: "/Unlink@CampusBot" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(replies[2].chatId, "2004");

    assert.deepEqual(seenIds, [
      { op: "consume", platform: "telegram", token: "tok_abc123", externalUserId: "777888" },
      { op: "resolve", platform: "telegram", externalUserId: "777888" },
      { op: "unlink", platform: "telegram", externalUserId: "777888" },
    ]);
  } finally {
    channelService.consumeLinkToken = origConsume;
    channelService.resolveUserIdentity = origResolve;
    channelService.unlinkChannel = origUnlink;
  }
});

test("telegramService (H4): /link blocked in all cases and @BotUsername forms, deletes credentials", async () => {
  telegramService._resetRateLimitersForTests();
  const origAsk = chatService.askAgent;
  const origResolve = channelService.resolveUserIdentity;

  chatService.askAgent = async () => {
    throw new Error("/link must NEVER reach chatService.askAgent");
  };
  channelService.resolveUserIdentity = async () => {
    throw new Error("/link must be intercepted before user resolution");
  };

  const cases = [
    { text: "/Link", msgId: 10, expectDelete: false },
    { text: "/link cs22001@student.uni.edu secret123", msgId: 11, expectDelete: true },
    { text: "/LINK@MyBot cs22001@student.uni.edu MyPass!", msgId: 12, expectDelete: true },
    { text: "/LiNk@CampusCopilotBot user@uni.edu pass", msgId: 13, expectDelete: true },
  ];

  const deleted = [];
  const replies = [];
  try {
    for (const c of cases) {
      const outcome = await telegramService.handleTelegramUpdate(
        makePrivateMessage({ chatId: 3003, fromId: 9003, text: c.text, messageId: c.msgId }),
        {
          sendReply: async (chatId, text) => replies.push({ chatId, text }),
          deleteMsg: async (chatId, msgId) => deleted.push({ chatId, msgId }),
        }
      );
      assert.equal(outcome.action, "link_disabled");
    }

    assert.deepEqual(deleted, [
      { chatId: "3003", msgId: 11 },
      { chatId: "3003", msgId: 12 },
      { chatId: "3003", msgId: 13 },
    ]);
    assert.equal(replies.length, 4);
    for (const r of replies) {
      assert.match(r.text, /disabled/i);
      assert.match(r.text, /\/start <token>/);
    }

    // /Help@MyBot works case-insensitively and omits plaintext /link instructions
    const helpOutcome = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 3003, fromId: 9003, text: "/Help@MyBot" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(helpOutcome.action, "help");
    assert.match(replies[4].text, /Campus Copilot/);
    assert.doesNotMatch(replies[4].text, /\/link <email>/i);
  } finally {
    chatService.askAgent = origAsk;
    channelService.resolveUserIdentity = origResolve;
  }
});

test("telegramService (H4 & H2): /Today@MyBot forwards prompt; empty LLM reply sends fallback", async () => {
  telegramService._resetRateLimitersForTests();
  const origResolve = channelService.resolveUserIdentity;
  const origAsk = chatService.askAgent;

  const mockUser = {
    userId: 1,
    role: "Student",
    studentId: 1,
    professorId: null,
    name: "Priya Sharma",
    email: "cs22001@student.uni.edu",
    tokenVersion: 0,
  };
  channelService.resolveUserIdentity = async () => mockUser;

  const forwarded = [];
  let replyPayload = { ok: true, reply: "Data Structures at 10:00 AM in Room 302." };
  chatService.askAgent = async ({ user, message, requestId }) => {
    forwarded.push({ user, message, requestId });
    return replyPayload;
  };

  const replies = [];
  try {
    const outcome = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 4004, fromId: 9004, text: "/Today@MyBot" }),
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

    // Empty reply triggers user-facing fallback instead of silence
    replyPayload = { ok: true, reply: "   " };
    const emptyOutcome = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 4004, fromId: 9004, text: "Tell me more" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(emptyOutcome.action, "agent_empty_reply");
    assert.match(replies[1].text, /empty response/i);
  } finally {
    channelService.resolveUserIdentity = origResolve;
    chatService.askAgent = origAsk;
  }
});

test("telegramService (H3): per-fromId rate limiters throttle /start and chat queries", async () => {
  telegramService._resetRateLimitersForTests();
  const prevChatLimit = process.env.TELEGRAM_CHAT_RATE_LIMIT;
  const prevLinkLimit = process.env.TELEGRAM_LINK_RATE_LIMIT;
  const prevEnable = process.env.ENABLE_RATE_LIMIT;
  process.env.TELEGRAM_CHAT_RATE_LIMIT = "2";
  process.env.TELEGRAM_LINK_RATE_LIMIT = "2";
  delete process.env.ENABLE_RATE_LIMIT;

  const origResolve = channelService.resolveUserIdentity;
  const origConsume = channelService.consumeLinkToken;
  const origAsk = chatService.askAgent;

  channelService.resolveUserIdentity = async () => ({
    userId: 7,
    role: "Student",
    studentId: 7,
    name: "Test User",
  });
  channelService.consumeLinkToken = async () => ({ ok: false, reason: "invalid_or_expired_token" });
  chatService.askAgent = async () => ({ ok: true, reply: "ok" });

  const replies = [];
  try {
    // 3rd /start <token> from same fromId is throttled
    const l1 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5001, fromId: 5001, text: "/start bad1" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    const l2 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5001, fromId: 5001, text: "/start bad2" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    const l3 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5001, fromId: 5001, text: "/start bad3" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(l1.action, "start_token_invalid");
    assert.equal(l2.action, "start_token_invalid");
    assert.equal(l3.action, "start_rate_limited");

    // 3rd chat query from same fromId is throttled
    const c1 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5002, fromId: 5002, text: "hello 1" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    const c2 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5002, fromId: 5002, text: "hello 2" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    const c3 = await telegramService.handleTelegramUpdate(
      makePrivateMessage({ chatId: 5002, fromId: 5002, text: "hello 3" }),
      { sendReply: async (chatId, text) => replies.push({ chatId, text }) }
    );
    assert.equal(c1.action, "agent_reply");
    assert.equal(c2.action, "agent_reply");
    assert.equal(c3.action, "chat_rate_limited");
  } finally {
    channelService.resolveUserIdentity = origResolve;
    channelService.consumeLinkToken = origConsume;
    chatService.askAgent = origAsk;
    if (prevChatLimit === undefined) delete process.env.TELEGRAM_CHAT_RATE_LIMIT;
    else process.env.TELEGRAM_CHAT_RATE_LIMIT = prevChatLimit;
    if (prevLinkLimit === undefined) delete process.env.TELEGRAM_LINK_RATE_LIMIT;
    else process.env.TELEGRAM_LINK_RATE_LIMIT = prevLinkLimit;
    if (prevEnable === undefined) delete process.env.ENABLE_RATE_LIMIT;
    else process.env.ENABLE_RATE_LIMIT = prevEnable;
  }
});

test("telegramService: chunkText preserves Unicode surrogate pairs and sanitizeTelegramError redacts tokens", () => {
  const text = `a${"🎓".repeat(5)}b`; // 7 code points, 12 UTF-16 code units
  const chunks = telegramService.chunkText(text, 3);
  assert.deepEqual(chunks, ["a🎓🎓", "🎓🎓🎓", "b"]);
  for (const chunk of chunks) {
    // No lone surrogates
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk), false);
  }

  assert.deepEqual(telegramService.parseCommand("/Start@MyBot tok_123"), {
    command: "/start",
    argsText: "tok_123",
    rawArgs: ["tok_123"],
  });

  const redacted = telegramService.sanitizeTelegramError({
    response: { status: 400, data: { description: "Bad request" } },
    message: "POST https://api.telegram.org/bot123456:SECRET_ABC/sendMessage failed",
  });
  assert.equal(redacted.includes("123456:SECRET_ABC"), false);

  const redactedMsg = telegramService.sanitizeTelegramError(
    new Error("connect failed for https://api.telegram.org/bot999:SUPERSECRET/sendMessage")
  );
  assert.equal(redactedMsg.includes("999:SUPERSECRET"), false);
  assert.match(redactedMsg, /bot\[REDACTED\]/);

  // AggregateError (Node 20 Happy Eyeballs 250ms autoSelectFamily timeout wrapped by axios)
  const agg = new AggregateError(
    [Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
     Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" })],
    ""
  );
  const axiosWrapped = Object.assign(new Error("Error"), { code: "ETIMEDOUT", cause: agg });
  const aggMsg = telegramService.sanitizeTelegramError(axiosWrapped);
  assert.match(aggMsg, /ETIMEDOUT/);
  assert.match(aggMsg, /ENETUNREACH/);
  assert.equal(telegramService.isRetryableNetworkError(axiosWrapped), true);
  assert.equal(telegramService.isRetryableNetworkError({ response: { status: 400 } }), false);
});

test("telegramService: sendTelegramMessage uses IPv4 keepAlive agent and retries transient AggregateError", async () => {
  const axios = require("axios");
  const origPost = axios.post;
  const origToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_TOKEN_VALUE";

  let calls = 0;
  let seenAgent = null;
  axios.post = async (_url, _body, opts) => {
    calls += 1;
    seenAgent = opts?.httpsAgent;
    if (calls === 1) {
      throw Object.assign(new Error("Error"), {
        name: "AggregateError",
        cause: new AggregateError(
          [Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })],
          ""
        ),
      });
    }
    return { data: { ok: true } };
  };

  try {
    await telegramService.sendTelegramMessage("12345", "hello world");
    assert.equal(calls, 2);
    assert.equal(seenAgent?.options?.family, 4);
    assert.equal(seenAgent?.options?.keepAlive, true);
  } finally {
    axios.post = origPost;
    if (origToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = origToken;
  }
});

test("channelService (H2, H3, H5): claimWebhookUpdate, createLinkToken invalidation, resolveUserIdentity, revokeAllUserChannelsAndTokens", async () => {
  channelService._resetForTests();
  const origQuery = pool.query;
  const origConnect = pool.connect;

  const queries = [];
  let claimRowCount = 1;
  pool.query = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes("INSERT INTO ProcessedWebhookUpdates")) {
      return { rowCount: claimRowCount, rows: claimRowCount ? [{ update_id: params[1] }] : [] };
    }
    if (sql.includes("FROM UserChannels uc")) {
      return {
        rows: [
          {
            user_id: 11,
            email: "student@uni.edu",
            is_active: true,
            token_version: 3,
            role_name: "Student",
            student_id: 101,
            entry_date: "2024-08-01",
            professor_id: null,
            name: "Asha",
          },
        ],
      };
    }
    return { rowCount: 0, rows: [] };
  };

  const txQueries = [];
  pool.connect = async () => ({
    query: async (sql, params) => {
      txQueries.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
    release: () => {},
  });

  try {
    // claimWebhookUpdate: newly claimed vs duplicate vs invalid
    assert.equal(await channelService.claimWebhookUpdate("telegram", 12345), true);
    const claimSql = queries.find((q) => q.sql.includes("ProcessedWebhookUpdates") && q.sql.includes("INSERT"));
    assert.ok(claimSql);
    assert.match(claimSql.sql, /ON CONFLICT \(platform, update_id\) DO UPDATE/i);
    assert.match(claimSql.sql, /24 hours/i);

    claimRowCount = 0;
    assert.equal(await channelService.claimWebhookUpdate("telegram", 12345), false);
    assert.equal(await channelService.claimWebhookUpdate("telegram", "not-a-number"), false);
    assert.equal(await channelService.claimWebhookUpdate("telegram", -5), false);

    // resolveUserIdentity returns tokenVersion
    const user = await channelService.resolveUserIdentity("telegram", "777888");
    assert.equal(user.tokenVersion, 3);
    const resolveSql = queries.find((q) => q.sql.includes("FROM UserChannels uc"));
    assert.match(resolveSql.sql, /token_version/i);

    // createLinkToken invalidates prior unused tokens inside transaction
    const tokenInfo = await channelService.createLinkToken(42, "telegram");
    assert.ok(tokenInfo.token);
    assert.equal(txQueries[0].sql, "BEGIN");
    assert.match(txQueries[1].sql, /UPDATE ChannelLinkTokens\s+SET used_at = NOW\(\)/i);
    assert.deepEqual(txQueries[1].params, [42, "telegram"]);
    assert.match(txQueries[2].sql, /INSERT INTO ChannelLinkTokens/i);
    assert.equal(txQueries[3].sql, "COMMIT");

    // revokeAllUserChannelsAndTokens uses caller's dbClient without touching pool
    const mockCalls = [];
    const mockClient = {
      query: async (sql, params) => {
        mockCalls.push({ sql, params });
        if (sql.includes("DELETE FROM UserChannels")) return { rowCount: 2 };
        if (sql.includes("UPDATE ChannelLinkTokens")) return { rowCount: 3 };
        return { rowCount: 0 };
      },
    };
    const revoked = await channelService.revokeAllUserChannelsAndTokens(42, mockClient);
    assert.deepEqual(revoked, { channelsRevoked: 2, tokensRevoked: 3 });
    assert.equal(mockCalls.length, 2);
    assert.match(mockCalls[0].sql, /DELETE FROM UserChannels WHERE user_id = \$1/i);
    assert.deepEqual(mockCalls[0].params, [42]);
    assert.match(mockCalls[1].sql, /UPDATE ChannelLinkTokens\s+SET used_at = NOW\(\)\s+WHERE user_id = \$1 AND used_at IS NULL/i);
    assert.deepEqual(mockCalls[1].params, [42]);
  } finally {
    pool.query = origQuery;
    pool.connect = origConnect;
  }
});

test("channels routes (C6, H2, H3, H5): fail-closed auth, dedup, async 200 ACK, rate limit, DELETE unlink", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const prevJwtSecret = process.env.JWT_SECRET;
  const prevBotUser = process.env.TELEGRAM_BOT_USERNAME;
  const prevEnableLimit = process.env.ENABLE_RATE_LIMIT;

  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
  process.env.TELEGRAM_BOT_USERNAME = "CampusCopilotTestBot";
  delete process.env.ENABLE_RATE_LIMIT;

  const origCreateToken = channelService.createLinkToken;
  const origClaim = channelService.claimWebhookUpdate;
  const origUnlinkByUser = channelService.unlinkChannelByUserAndPlatform;
  const origHandleUpdate = telegramService.handleTelegramUpdate;
  const origSendTelegram = telegramService.sendTelegramMessage;
  const origPoolQuery = pool.query;

  const claimedIds = new Set();
  const processedUpdates = [];
  const fallbackReplies = [];
  const unlinkCalls = [];
  let forceAsyncError = false;

  pool.query = async (sql, params) => {
    if (sql.includes("FROM Users u") && sql.includes("token_version")) {
      return {
        rows: [
          {
            user_id: params[0],
            email: "student@uni.edu",
            is_active: true,
            token_version: 0,
            role_name: "Student",
            student_id: 4,
            professor_id: null,
            name: "Priya",
            entry_date: "2022-08-15",
          },
        ],
        rowCount: 1,
      };
    }
    return origPoolQuery.call(pool, sql, params);
  };
  channelService.createLinkToken = async (userId, platform) => ({
    token: `tok_for_${userId}_${platform}`,
    expiresAt: "2026-12-23T12:30:00.000Z",
  });
  channelService.claimWebhookUpdate = async (_platform, updateId) => {
    const key = String(updateId);
    if (claimedIds.has(key)) return false;
    claimedIds.add(key);
    return true;
  };
  channelService.unlinkChannelByUserAndPlatform = async (userId, platform) => {
    unlinkCalls.push({ userId, platform });
    if (userId === 42 && platform === "telegram") return 1;
    return 0;
  };
  telegramService.sendTelegramMessage = async (chatId, text) => {
    fallbackReplies.push({ chatId, text });
  };

  const app = require("../index");
  const channelRoutes = require("../routes/channels");
  const { server, baseUrl } = await startServer(app);

  try {
    // 1. C6: fail-closed when TELEGRAM_WEBHOOK_SECRET is unset in production (or non-test)
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    process.env.NODE_ENV = "production";
    const noSecretProd = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 100, message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "/help" } }),
    });
    assert.equal(noSecretProd.status, 503);

    process.env.NODE_ENV = "test";
    assert.equal(
      channelRoutes.verifyTelegramSecret({ header: () => undefined }),
      true
    );
    process.env.NODE_ENV = "production";
    assert.equal(
      channelRoutes.verifyTelegramSecret({ header: () => undefined }),
      false
    );

    // 2. C6: secret configured -> missing header 401, wrong length 401
    process.env.TELEGRAM_WEBHOOK_SECRET = "tg-secret-xyz";
    const missingHeader = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 101 }),
    });
    assert.equal(missingHeader.status, 401);

    const shortWrong = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "short",
      },
      body: JSON.stringify({ update_id: 101 }),
    });
    assert.equal(shortWrong.status, 401);

    // 3. H2: invalid update_id returns 400
    const badUpdateId = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret-xyz",
      },
      body: JSON.stringify({ message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "/help" } }),
    });
    assert.equal(badUpdateId.status, 400);

    // 4. H2: immediate 200 ACK without leaking userId/action, even while slow handler runs
    let resolverRef;
    const slowPromise = new Promise((resolve) => {
      resolverRef = resolve;
    });
    telegramService.handleTelegramUpdate = async (update) => {
      processedUpdates.push(update.update_id);
      if (forceAsyncError) throw new Error("Simulated LLM boom");
      if (update.update_id === 202) {
        await slowPromise;
      }
      return { handled: true, action: "agent_reply", userId: 999 };
    };

    const slowRes = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret-xyz",
      },
      body: JSON.stringify({
        update_id: 202,
        message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "Slow query" },
      }),
    });
    assert.equal(slowRes.status, 200);
    assert.deepEqual(await slowRes.json(), { ok: true });

    // Duplicate update_id returns 200 { ok: true } and is NOT processed twice
    const dupRes = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret-xyz",
      },
      body: JSON.stringify({
        update_id: 202,
        message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "Slow query" },
      }),
    });
    assert.equal(dupRes.status, 200);
    assert.deepEqual(await dupRes.json(), { ok: true });

    resolverRef();
    await channelRoutes.waitForPendingUpdates(2000);
    assert.deepEqual(processedUpdates, [202]);

    // Async handler error sends fallback reply to private chat
    forceAsyncError = true;
    const errRes = await fetch(`${baseUrl}/api/channels/telegram/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "tg-secret-xyz",
      },
      body: JSON.stringify({
        update_id: 203,
        message: { chat: { id: 88, type: "private" }, from: { id: 88 }, text: "Boom" },
      }),
    });
    assert.equal(errRes.status, 200);
    await channelRoutes.waitForPendingUpdates(2000);
    assert.equal(fallbackReplies.length, 1);
    assert.equal(fallbackReplies[0].chatId, "88");
    assert.match(fallbackReplies[0].text, /something went wrong/i);

    // 5. H5: DELETE /api/channels/linked/:platform
    const unauthDel = await fetch(`${baseUrl}/api/channels/linked/telegram`, {
      method: "DELETE",
    });
    assert.equal(unauthDel.status, 401);

    const jwt42 = jwt.sign(
      { userId: 42, role: "Student", tokenVersion: 0 },
      process.env.JWT_SECRET,
      { algorithm: "HS256" }
    );
    const badPlatformDel = await fetch(`${baseUrl}/api/channels/linked/slack`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${jwt42}` },
    });
    assert.equal(badPlatformDel.status, 400);

    const okDel = await fetch(`${baseUrl}/api/channels/linked/telegram`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${jwt42}` },
    });
    assert.equal(okDel.status, 200);
    assert.deepEqual(await okDel.json(), { ok: true, platform: "telegram", unlinked: true });
    assert.deepEqual(unlinkCalls, [{ userId: 42, platform: "telegram" }]);

    const jwt99 = jwt.sign(
      { userId: 99, role: "Student", tokenVersion: 0 },
      process.env.JWT_SECRET,
      { algorithm: "HS256" }
    );
    const missingDel = await fetch(`${baseUrl}/api/channels/linked/telegram`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${jwt99}` },
    });
    assert.equal(missingDel.status, 404);
    assert.deepEqual(unlinkCalls, [
      { userId: 42, platform: "telegram" },
      { userId: 99, platform: "telegram" },
    ]);

    // 6. link-token requires JWT and returns deepLink
    const unauthLink = await fetch(`${baseUrl}/api/channels/link-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "telegram" }),
    });
    assert.equal(unauthLink.status, 401);

    const authLink = await fetch(`${baseUrl}/api/channels/link-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt42}`,
      },
      body: JSON.stringify({ platform: "telegram" }),
    });
    assert.equal(authLink.status, 200);
    const linkJson = await authLink.json();
    assert.equal(
      linkJson.deepLink,
      "https://t.me/CampusCopilotTestBot?start=tok_for_42_telegram"
    );

    // 7. H3: POST /link-token rate limit (default 10 per 15m per user)
    const jwtRate = jwt.sign(
      { userId: 9001, role: "Student", tokenVersion: 0 },
      process.env.JWT_SECRET,
      { algorithm: "HS256" }
    );
    let saw429 = false;
    for (let i = 0; i < 11; i += 1) {
      const r = await fetch(`${baseUrl}/api/channels/link-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwtRate}`,
        },
        body: JSON.stringify({ platform: "telegram" }),
      });
      if (i < 10) {
        assert.equal(r.status, 200);
      } else {
        assert.equal(r.status, 429);
        saw429 = true;
      }
    }
    assert.equal(saw429, true);
  } finally {
    await channelRoutes.waitForPendingUpdates(1000);
    pool.query = origPoolQuery;
    channelService.createLinkToken = origCreateToken;
    channelService.claimWebhookUpdate = origClaim;
    channelService.unlinkChannelByUserAndPlatform = origUnlinkByUser;
    telegramService.handleTelegramUpdate = origHandleUpdate;
    telegramService.sendTelegramMessage = origSendTelegram;

    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;
    if (prevBotUser === undefined) delete process.env.TELEGRAM_BOT_USERNAME;
    else process.env.TELEGRAM_BOT_USERNAME = prevBotUser;
    if (prevEnableLimit === undefined) delete process.env.ENABLE_RATE_LIMIT;
    else process.env.ENABLE_RATE_LIMIT = prevEnableLimit;

    server.close();
  }
});
