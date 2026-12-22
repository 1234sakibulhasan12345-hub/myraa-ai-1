import "dotenv/config";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { getSakibHealthMetadata, sakibProtectedRouter, sakibPublicOAuthCallbackRouter } from "./sakibRouter";

const app = express();
app.use(helmet());
app.use(express.json({ limit: "10mb" }));

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        cb(null, true);
      } else {
        cb(new Error("Origin not allowed by CORS policy"));
      }
    },
    credentials: true,
  })
);

app.use(
  rateLimit({
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

// Public health check (merge getSakibHealthMetadata() into myraa-super-brain-backend's existing /health)
app.get("/health", async (_req, res) => {
  const sakib = await getSakibHealthMetadata();
  res.json({
    status: "ok",
    service: "sakib-ai-router-preview",
    ...sakib,
    timestampEpochMs: Date.now(),
  });
});

// Mount public OAuth callback BEFORE global Firebase Auth middleware!
app.use(sakibPublicOAuthCallbackRouter);

// Mount authenticated SAKIB AI routes AFTER global Firebase Auth middleware!
app.use(sakibProtectedRouter);

const port = Number(process.env.PORT || 8080);
app.listen(port, () => {
  console.log(`SAKIB AI integration router preview listening on port ${port}`);
});
