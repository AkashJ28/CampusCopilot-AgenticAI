const express = require("express");
const router = express.Router();
const axios = require("axios");
require("dotenv").config();
const logger = require("../utils/logger");
const { sendCriticalAlert, resolveAlert } = require("../services/notifier");

const NON_REMEDIABLE_LLM_ERRORS = new Set([
  "RateLimitError",
  "AuthenticationError",
  "PermissionDeniedError",
]);

function getUtcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

let dailyUsage = {
  date: getUtcDateKey(),
  count: 0,
  warned80: false,
  blockedAlerted: false,
};

function getDailyUsageState() {
  const today = getUtcDateKey();
  if (dailyUsage.date !== today) {
    dailyUsage = {
      date: today,
      count: 0,
      warned80: false,
      blockedAlerted: false,
    };
  }
  return dailyUsage;
}

// Handle chat requests
router.post("/", async (req, res) => {
  const user = req.user;
  const { message } = req.body;

  if (!message) {
    return res.status(400).json({ error: "A message is required." });
  }
  if (!process.env.AI_AGENT_URL) {
    logger.error("ai_agent_config_missing", { requestId: req.requestId });
    return res.status(500).json({ error: "AI Agent config error." });
  }

  // Global daily AI cost cap (bypassed when ENABLE_RATE_LIMIT=false for local benchmarks)
  if (process.env.ENABLE_RATE_LIMIT !== "false") {
    const parsedLimit = Number(process.env.DAILY_CHAT_LIMIT);
    const dailyLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 150;
    const usage = getDailyUsageState();

    if (usage.count >= dailyLimit) {
      if (!usage.blockedAlerted) {
        usage.blockedAlerted = true;
        sendCriticalAlert(
          "ai_daily_cap_reached",
          "Daily AI Usage Cap Reached",
          {
            date: usage.date,
            count: usage.count,
            limit: dailyLimit,
            requestId: req.requestId,
          },
          {
            severity: "CRITICAL",
            remediable: false,
            runbookHint: "Daily AI cap reached to protect Azure OpenAI budget.",
          }
        ).catch(() => {});
      }
      return res.status(429).json({
        error: "Daily AI usage limit reached. Please try again tomorrow.",
      });
    }

    usage.count += 1;
    const warnThreshold = Math.floor(dailyLimit * 0.8);
    if (!usage.warned80 && usage.count >= warnThreshold) {
      usage.warned80 = true;
      sendCriticalAlert(
        "ai_daily_cap_warning",
        "Daily AI Usage Reached 80% Threshold",
        {
          date: usage.date,
          count: usage.count,
          limit: dailyLimit,
          requestId: req.requestId,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Monitor Azure OpenAI usage; daily cap will block at 100%.",
        }
      ).catch(() => {});
    }
  }

  try {
    // Build data for Python agent (never log plaintext PII/prompts)
    const agentPayload = {
      query: message,
      user_identity: {
        userId: user.userId,
        role: user.role,
        studentId: user.studentId,
        professorId: user.professorId,
        name: user.name,
        email: user.email,
        entryDate: user.entryDate,
      },
    };

    logger.info("chat_forward_to_agent", {
      requestId: req.requestId,
      userId: user.userId,
      role: user.role,
    });

    // Send request to AI agent with X-Request-Id tracing
    const aiAgentBaseUrl = process.env.AI_AGENT_URL.replace(/\/+$/, "");
    const headers = {};
    if (req.requestId) {
      headers["X-Request-Id"] = req.requestId;
    }

    const aiAgentResponse = await axios.post(
      `${aiAgentBaseUrl}/ask`,
      agentPayload,
      { headers, timeout: 60000 }
    );

    const metadata = aiAgentResponse.data?.metadata;

    if (metadata?.error === true) {
      const errorType = metadata.error_type || "UnknownAgentError";
      const remediable = !NON_REMEDIABLE_LLM_ERRORS.has(errorType);

      logger.error("ai_agent_upstream_error", {
        requestId: req.requestId,
        errorType,
        tier: metadata.tier,
      });

      sendCriticalAlert(
        "ai_agent_upstream_error",
        "Azure/AI Agent Error",
        { requestId: req.requestId, errorType, tier: metadata.tier },
        {
          severity: "CRITICAL",
          remediable,
          runbookHint:
            "Check Azure OpenAI quota/auth or inspect ai-agent traceback by requestId",
        }
      ).catch(() => {});

      return res
        .status(502)
        .json({ error: "AI service encountered an error. Please try again." });
    }

    resolveAlert("ai_agent_upstream_error", "AI Agent Recovered", {
      requestId: req.requestId,
    }).catch(() => {});
    resolveAlert("ai_agent_unreachable", "AI Agent Reachable Again", {
      requestId: req.requestId,
    }).catch(() => {});

    if (
      typeof metadata?.logic_trace === "string" &&
      metadata.logic_trace.includes("[SEC_ALERT: ID_MISMATCH_ATTEMPTED]")
    ) {
      sendCriticalAlert(
        "security_id_mismatch",
        "Unauthorized ID Access Attempt Blocked",
        {
          userId: user.userId,
          role: user.role,
          requestId: req.requestId,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Review user activity for attempted ID spoofing.",
        }
      ).catch(() => {});
    }

    const finalAnswer = aiAgentResponse.data.response;

    return res.json({
      reply: finalAnswer,
      metadata,
    });
  } catch (err) {
    const status = err.response?.status || "network";
    logger.error("ai_agent_unreachable", {
      requestId: req.requestId,
      status,
      message: err.message,
    });
    sendCriticalAlert(
      "ai_agent_unreachable",
      "Failed to Reach AI Agent",
      { requestId: req.requestId, status, message: err.message },
      {
        severity: "CRITICAL",
        remediable: false,
        runbookHint: "Check local FastAPI process on 127.0.0.1:8000 or AI_AGENT_URL.",
      }
    ).catch(() => {});
    return res
      .status(500)
      .json({ error: "Error processing your request via AI Agent." });
  }
});

router._resetDailyUsageForTests = function _resetDailyUsageForTests() {
  dailyUsage = {
    date: getUtcDateKey(),
    count: 0,
    warned80: false,
    blockedAlerted: false,
  };
};

module.exports = router;
