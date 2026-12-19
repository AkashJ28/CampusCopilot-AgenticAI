require("dotenv").config();
const express = require("express");
const cors = require("cors");
const app = express();

// Trust first proxy (e.g. Render/Nginx) so rate limiters inspect real client IPs
app.set("trust proxy", 1);

const authMiddleware = require("./middleware/authMiddleware");
const internalAuthMiddleware = require("./middleware/internalAuthMiddleware");
const { createRateLimiter } = require("./middleware/rateLimiter");


const authRoutes = require("./routes/auth");
const studentRoutes = require("./routes/students");
const professorRoutes = require("./routes/professors");
const courseRoutes = require("./routes/courses");
const recruiterRoutes = require("./routes/recruiters");
const chatRoutes = require("./routes/chat");
const semesterRoutes = require("./routes/semesters");
const placementsRoutes = require("./routes/placements");

const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/+$/, "");
      if (allowedOrigins.includes("*") || allowedOrigins.includes(normalized)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json());

const windowMinutes = Number(process.env.RATE_LIMIT_WINDOW_MINUTES) || 15;
const windowMs = windowMinutes * 60 * 1000;

const authLimiter = createRateLimiter({
  windowMs,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX) || 20,
  message: "Too many authentication attempts. Please try again later.",
});

const chatLimiter = createRateLimiter({
  windowMs,
  max: Number(process.env.CHAT_RATE_LIMIT_MAX) || 30,
  message: "Chat rate limit exceeded. Please wait before sending more messages.",
  keyGenerator: (req) => `${req.ip}:${req.user?.userId || "anon"}`,
});

app.get("/", (req, res) => res.send("✅ Backend API is live and responding!"));
app.get("/api/health", (req, res) => res.json({ status: "ok" }));

app.use("/api/auth", authLimiter, authRoutes);

app.use("/api/chat", authMiddleware, chatLimiter, chatRoutes);

app.use("/api/students", internalAuthMiddleware, studentRoutes);
app.use("/api/professors", internalAuthMiddleware, professorRoutes);
app.use("/api/courses", internalAuthMiddleware, courseRoutes);
app.use("/api/recruiters", internalAuthMiddleware, recruiterRoutes);
app.use("/api/semesters", internalAuthMiddleware, semesterRoutes);
app.use("/api/placements", internalAuthMiddleware, placementsRoutes);

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`✅ Backend API server is running on port ${PORT}`);
});
