const express = require("express");
const router = express.Router();
const {
  askAgent,
  getCircuitBreakerState,
  getDailyUsageSnapshot,
  _resetForTests,
} = require("../services/chatService");

// Handle web chat requests
router.post("/", async (req, res) => {
  const result = await askAgent({
    user: req.user,
    message: req.body?.message,
    requestId: req.requestId,
  });

  if (!result.ok) {
    return res.status(result.statusCode).json({ error: result.error });
  }

  return res.json({
    reply: result.reply,
    metadata: result.metadata,
  });
});

router.getCircuitBreakerState = getCircuitBreakerState;
router.getDailyUsageSnapshot = getDailyUsageSnapshot;
router._resetForTests = _resetForTests;

module.exports = router;
