const axios = require("axios");
require("dotenv").config();
const logger = require("../utils/logger");
const { sendCriticalAlert, resolveAlert } = require("./notifier");
const { recordChatCompletion } = require("./metrics");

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

const circuitBreaker = {
  consecutiveFailures: 0,
  openUntil: 0,
  halfOpenInFlight: false,
};

function getBreakerConfig() {
  const threshold = Number(process.env.CIRCUIT_BREAKER_THRESHOLD);
  const cooldownMs = Number(process.env.CIRCUIT_BREAKER_COOLDOWN_MS);
  return {
    threshold: Number.isFinite(threshold) && threshold > 0 ? threshold : 5,
    cooldownMs:
      Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 30000,
  };
}

function recordBreakerFailure(requestId) {
  const { threshold, cooldownMs } = getBreakerConfig();
  circuitBreaker.halfOpenInFlight = false;
  circuitBreaker.consecutiveFailures += 1;
  if (circuitBreaker.consecutiveFailures >= threshold) {
    circuitBreaker.openUntil = Date.now() + cooldownMs;
    logger.error("ai_agent_circuit_opened", {
      requestId,
      consecutiveFailures: circuitBreaker.consecutiveFailures,
      cooldownMs,
    });
  }
}

function resetBreaker() {
  circuitBreaker.consecutiveFailures = 0;
  circuitBreaker.openUntil = 0;
  circuitBreaker.halfOpenInFlight = false;
}

function getCircuitBreakerState() {
  const now = Date.now();
  let state = "closed";
  if (circuitBreaker.openUntil > now) {
    state = "open";
  } else if (circuitBreaker.openUntil > 0) {
    state = "half_open";
  }
  return {
    state,
    consecutiveFailures: circuitBreaker.consecutiveFailures,
    openRemainingMs: Math.max(0, circuitBreaker.openUntil - now),
  };
}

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

/**
 * Forward a user query to the FastAPI AI Agent with circuit breaking,
 * daily cost caps, zero-trust identity injection, and telemetry.
 */
async function askAgent({ user, message, requestId }) {
  if (!message) {
    return { ok: false, statusCode: 400, error: "A message is required." };
  }
  if (!process.env.AI_AGENT_URL) {
    logger.error("ai_agent_config_missing", { requestId });
    return { ok: false, statusCode: 500, error: "AI Agent config error." };
  }

  const now = Date.now();
  let isHalfOpenProbe = false;
  if (circuitBreaker.openUntil > now) {
    logger.warn("ai_agent_circuit_open", {
      requestId,
      retryAfterMs: circuitBreaker.openUntil - now,
    });
    return {
      ok: false,
      statusCode: 503,
      error: "AI service temporarily unavailable. Please try again shortly.",
    };
  }
  if (circuitBreaker.openUntil > 0) {
    if (circuitBreaker.halfOpenInFlight) {
      return {
        ok: false,
        statusCode: 503,
        error: "AI service temporarily unavailable. Please try again shortly.",
      };
    }
    circuitBreaker.halfOpenInFlight = true;
    isHalfOpenProbe = true;
  }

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
            requestId,
          },
          {
            severity: "CRITICAL",
            remediable: false,
            runbookHint: "Daily AI cap reached to protect Azure OpenAI budget.",
          }
        ).catch(() => {});
      }
      return {
        ok: false,
        statusCode: 429,
        error: "Daily AI usage limit reached. Please try again tomorrow.",
      };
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
          requestId,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Monitor Azure OpenAI usage; daily cap will block at 100%.",
        }
      ).catch(() => {});
    }
  }

  const agentStartMs = Date.now();
  try {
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
      requestId,
      userId: user.userId,
      role: user.role,
    });

    const aiAgentBaseUrl = process.env.AI_AGENT_URL.replace(/\/+$/, "");
    const headers = {};
    if (requestId) {
      headers["X-Request-Id"] = requestId;
    }

    const aiAgentResponse = await axios.post(
      `${aiAgentBaseUrl}/ask`,
      agentPayload,
      { headers, timeout: 60000 }
    );

    const aiAgentLatencyMs = Date.now() - agentStartMs;
    const metadata = aiAgentResponse.data?.metadata;

    if (metadata?.error === true) {
      recordBreakerFailure(requestId);
      const errorType = metadata.error_type || "UnknownAgentError";
      const remediable = !NON_REMEDIABLE_LLM_ERRORS.has(errorType);

      logger.error("ai_agent_upstream_error", {
        requestId,
        errorType,
        tier: metadata.tier,
        aiAgentLatencyMs,
      });

      sendCriticalAlert(
        "ai_agent_upstream_error",
        "Azure/AI Agent Error",
        {
          requestId,
          errorType,
          tier: metadata.tier,
          aiAgentLatencyMs,
        },
        {
          severity: "CRITICAL",
          remediable,
          runbookHint:
            "Check Azure OpenAI quota/auth or inspect ai-agent traceback by requestId",
        }
      ).catch(() => {});

      return {
        ok: false,
        statusCode: 502,
        error: "AI service encountered an error. Please try again.",
      };
    }

    resetBreaker();
    resolveAlert("ai_agent_upstream_error", "AI Agent Recovered", {
      requestId,
    }).catch(() => {});
    resolveAlert("ai_agent_unreachable", "AI Agent Reachable Again", {
      requestId,
    }).catch(() => {});

    if (metadata?.security_event === "id_mismatch") {
      sendCriticalAlert(
        "security_id_mismatch",
        "Unauthorized ID Access Attempt Blocked",
        {
          userId: user.userId,
          role: user.role,
          requestId,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Review user activity for attempted ID spoofing.",
        }
      ).catch(() => {});
    }

    recordChatCompletion({
      latencyMs: aiAgentLatencyMs,
      tokens: metadata?.token_usage_estimated,
      costUsd: metadata?.estimated_cost_usd,
    });

    logger.info("chat_completed", {
      requestId,
      userId: user.userId,
      aiAgentLatencyMs,
      tier: metadata?.tier,
      groundingStatus: metadata?.grounding_status,
      tokenUsageEstimated: metadata?.token_usage_estimated,
      estimatedCostUsd: metadata?.estimated_cost_usd,
      escalated: metadata?.escalated,
    });

    const parsedSlow = Number(process.env.SLOW_CHAT_WARN_MS);
    const slowWarnMs =
      Number.isFinite(parsedSlow) && parsedSlow > 0 ? parsedSlow : 15000;
    if (aiAgentLatencyMs >= slowWarnMs) {
      sendCriticalAlert(
        "slow_ai_response",
        "Slow AI Agent Response",
        {
          requestId,
          aiAgentLatencyMs,
          thresholdMs: slowWarnMs,
          tier: metadata?.tier,
        },
        {
          severity: "WARNING",
          remediable: false,
          runbookHint: "Check Azure OpenAI latency or Neon query performance.",
        }
      ).catch(() => {});
    }

    return {
      ok: true,
      reply: aiAgentResponse.data.response,
      metadata,
    };
  } catch (err) {
    if (isHalfOpenProbe) {
      circuitBreaker.halfOpenInFlight = false;
    }
    const httpStatus = err.response?.status;
    if (!httpStatus || httpStatus >= 500) {
      recordBreakerFailure(requestId);
    }
    const status = httpStatus || "network";
    const aiAgentLatencyMs = Date.now() - agentStartMs;
    logger.error("ai_agent_unreachable", {
      requestId,
      status,
      aiAgentLatencyMs,
      message: err.message,
    });
    sendCriticalAlert(
      "ai_agent_unreachable",
      "Failed to Reach AI Agent",
      {
        requestId,
        status,
        aiAgentLatencyMs,
        message: err.message,
      },
      {
        severity: "CRITICAL",
        remediable: false,
        runbookHint: "Check local FastAPI process on 127.0.0.1:8000 or AI_AGENT_URL.",
      }
    ).catch(() => {});
    return {
      ok: false,
      statusCode: 500,
      error: "Error processing your request via AI Agent.",
    };
  }
}

function _resetForTests() {
  dailyUsage = {
    date: getUtcDateKey(),
    count: 0,
    warned80: false,
    blockedAlerted: false,
  };
  resetBreaker();
}

module.exports = {
  askAgent,
  getCircuitBreakerState,
  _resetForTests,
};
