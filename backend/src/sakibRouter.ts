import crypto from "crypto";
import { Router } from "express";
import { google } from "googleapis";
import { z } from "zod";
import { escapeHtml } from "./crypto";
import {
  AuthedRequest,
  db,
  requireFirebaseAuth,
  serverTimestamp,
  storage,
  writeAuditLog,
} from "./firebase";
import { checkFfmpegAvailable } from "./ffmpeg";
import {
  buildYouTubeAuthUrl,
  disconnectAndRevoke,
  fetchChannelComments,
  fetchChannelVideos,
  fetchLiveChannelAndAnalytics,
  getAuthorizedClient,
  getOAuthMissingEnvVars,
  handleOAuthCallback,
  isOAuthConfigured,
  postYouTubeCommentReply,
  YOUTUBE_SCOPES,
} from "./oauth";
import { createVideoProviderFromEnv } from "./providers/videoProvider";
import { createVoiceProviderFromEnv } from "./providers/voiceProvider";
import {
  buildDedupeJobId,
  checkRedisHealth,
  getAutomationQueue,
  getQueueHealthCounts,
  isRedisConfigured,
  removeUserJob,
  retryUserJob,
} from "./queue";

function isAutopilotMode(mode?: string): boolean {
  const m = String(mode || "").trim().toLowerCase();
  return m === "full autopilot mode" || m === "autopilot";
}

function getProviderDiagnostics() {
  const videoProvider = createVideoProviderFromEnv();
  const voiceProvider = createVoiceProviderFromEnv();
  const oauthMissingEnv = getOAuthMissingEnvVars();
  const storageBucketConfigured = Boolean(process.env.FIREBASE_STORAGE_BUCKET?.trim());
  const redisConfigured = isRedisConfigured();
  return {
    oauthConfigured: oauthMissingEnv.length === 0,
    oauthMissingEnv,
    videoProviderName: videoProvider.name,
    videoProviderConfigured: videoProvider.isConfigured(),
    videoProviderMissingEnv: videoProvider.missingEnvVars(),
    voiceProviderName: voiceProvider.name,
    voiceProviderConfigured: voiceProvider.isConfigured(),
    voiceProviderMissingEnv: voiceProvider.missingEnvVars(),
    storageBucketConfigured,
    storageMissingEnv: storageBucketConfigured ? [] : ["FIREBASE_STORAGE_BUCKET"],
    redisConfigured,
    redisMissingEnv: redisConfigured ? [] : ["REDIS_URL"],
  };
}

/**
 * Drop-in additive Express integration for https://myraa-super-brain-backend.onrender.com
 *
 * Mount order inside myraa-super-brain-backend (CRITICAL):
 * 1. Merge `await getSakibHealthMetadata()` into the existing GET /health JSON response.
 * 2. Mount `sakibPublicOAuthCallbackRouter` BEFORE the global FIREBASE_AUTH_REQUIRED middleware
 *    so Google's OAuth redirect callback (no Bearer token) is not blocked with HTTP 401.
 * 3. Mount `sakibProtectedRouter` AFTER the existing Firebase Auth middleware.
 */
export async function getSakibHealthMetadata() {
  const [redisConnected, ffmpegAvailable] = await Promise.all([
    checkRedisHealth(),
    checkFfmpegAvailable(),
  ]);
  const diag = getProviderDiagnostics();
  return {
    sakibModuleInstalled: true,
    timezoneDefault: process.env.DEFAULT_TIMEZONE || "Asia/Dhaka",
    ffmpegAvailable,
    oauthConfigured: diag.oauthConfigured,
    oauthMissingEnv: diag.oauthMissingEnv,
    redisConfigured: diag.redisConfigured,
    redisConnected,
    videoProviderName: diag.videoProviderName,
    videoProviderConfigured: diag.videoProviderConfigured,
    videoProviderMissingEnv: diag.videoProviderMissingEnv,
    voiceProviderName: diag.voiceProviderName,
    voiceProviderConfigured: diag.voiceProviderConfigured,
    voiceProviderMissingEnv: diag.voiceProviderMissingEnv,
    storageBucketConfigured: diag.storageBucketConfigured,
    youtubeScopes: YOUTUBE_SCOPES,
  };
}

// Public OAuth redirect callback — MUST be registered BEFORE global Firebase Auth middleware!
export const sakibPublicOAuthCallbackRouter = Router();

sakibPublicOAuthCallbackRouter.get("/api/oauth/youtube/callback", async (req, res) => {
  const code = String(req.query.code || "");
  const state = String(req.query.state || "");
  const error = String(req.query.error || "");

  if (error) {
    res.status(400).send(`YouTube authorization cancelled or denied: ${escapeHtml(error)}`);
    return;
  }
  if (!code || !state) {
    res.status(400).send("Missing OAuth code or state parameter.");
    return;
  }
  try {
    await handleOAuthCallback(code, state);
    const deepLink = process.env.APP_DEEP_LINK_REDIRECT || "sakibai://oauth/youtube";
    const safeDeepLink = deepLink.startsWith("sakibai://") ? escapeHtml(deepLink) : "sakibai://oauth/youtube";
    res.status(200).send(
      `<!DOCTYPE html><html><body style="background:#070B1A;color:#F1F5FF;font-family:sans-serif;text-align:center;padding:48px;">
      <h2>YouTube Account Connected</h2>
      <p>Your OAuth tokens are encrypted on myraa-super-brain-backend.</p>
      <p><a href="${safeDeepLink}?status=connected" style="color:#22D3EE;">Return to SAKIB AI App</a></p>
      </body></html>`
    );
  } catch (err) {
    res.status(400).send(`OAuth callback failed: ${escapeHtml(err instanceof Error ? err.message : "Error")}`);
  }
});

// Protected SAKIB AI routes — require verified Firebase ID token
export const sakibProtectedRouter = Router();

// Allow mounting standalone OR behind myraa's existing global auth middleware.
// If myraa already populated req.uid, pass straight through; otherwise verify via Firebase Admin.
sakibProtectedRouter.use((req: AuthedRequest, res, next) => {
  const existingUid = (req as unknown as { user?: { uid?: string } }).user?.uid;
  if (req.uid) return next();
  if (existingUid) {
    req.uid = existingUid;
    return next();
  }
  return requireFirebaseAuth(req, res, next);
});

sakibProtectedRouter.get("/api/sakib/status", async (req: AuthedRequest, res) => {
  const [meta, queueCounts] = await Promise.all([
    getSakibHealthMetadata(),
    getQueueHealthCounts(),
  ]);
  res.json({
    ...meta,
    queueCounts,
    uid: req.uid,
    timestampEpochMs: Date.now(),
  });
});

sakibProtectedRouter.get("/api/providers/status", async (_req: AuthedRequest, res) => {
  const ffmpegAvailable = await checkFfmpegAvailable();
  const diag = getProviderDiagnostics();
  res.json({
    ffmpegAvailable,
    ...diag,
    communityPublishSupported: false,
    communityPublishReason: "YouTube Data API v3 does not expose public Community Tab write endpoints.",
  });
});

// ── 1. REAL GOOGLE OAUTH 2.0 FOR YOUTUBE ──
sakibProtectedRouter.post("/api/oauth/youtube/start", async (req: AuthedRequest, res) => {
  try {
    if (!isOAuthConfigured()) {
      res.status(503).json({
        error:
          "Google OAuth 2.0 credentials are missing on Render. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_URI, and TOKEN_ENCRYPTION_KEY.",
      });
      return;
    }
    const authUrl = buildYouTubeAuthUrl(req.uid!);
    res.json({ authUrl, scopes: YOUTUBE_SCOPES });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to initialize OAuth." });
  }
});

sakibProtectedRouter.get("/api/youtube/channel", async (req: AuthedRequest, res) => {
  try {
    const data = await fetchLiveChannelAndAnalytics(req.uid!);
    res.json(data);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch YouTube channel.";
    const status = msg.includes("No YouTube account") ? 404 : 502;
    res.status(status).json({ connected: false, error: msg });
  }
});

sakibProtectedRouter.post("/api/oauth/youtube/disconnect", async (req: AuthedRequest, res) => {
  try {
    await disconnectAndRevoke(req.uid!);
    res.json({ disconnected: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Disconnect failed." });
  }
});

sakibProtectedRouter.get("/api/youtube/trends", async (req: AuthedRequest, res) => {
  try {
    const region = String(req.query.region || "BD").toUpperCase().slice(0, 2);
    const { client } = await getAuthorizedClient(req.uid!);
    const yt = google.youtube({ version: "v3", auth: client });
    const response = await yt.videos.list({
      part: ["snippet", "statistics"],
      chart: "mostPopular",
      regionCode: region,
      maxResults: 15,
    });
    res.json({
      region,
      measuredData: true,
      items: (response.data.items || []).map((v) => ({
        videoId: v.id,
        title: v.snippet?.title,
        channelTitle: v.snippet?.channelTitle,
        publishedAt: v.snippet?.publishedAt,
        views: v.statistics?.viewCount ? Number(v.statistics.viewCount) : null,
        likes: v.statistics?.likeCount ? Number(v.statistics.likeCount) : null,
      })),
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "YouTube Trends request failed." });
  }
});

sakibProtectedRouter.get("/api/youtube/videos", async (req: AuthedRequest, res) => {
  try {
    const videos = await fetchChannelVideos(req.uid!, Number(req.query.maxResults || 20));
    res.json({ videos });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch YouTube videos.";
    const status = msg.includes("No YouTube account") ? 404 : 502;
    res.status(status).json({ error: msg, code: status === 404 ? "NOT_CONNECTED" : "YOUTUBE_API_ERROR" });
  }
});

sakibProtectedRouter.get("/api/youtube/comments", async (req: AuthedRequest, res) => {
  try {
    const comments = await fetchChannelComments(req.uid!, Number(req.query.maxResults || 20));
    res.json({ comments });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch YouTube comments.";
    const status = msg.includes("No YouTube account") ? 404 : 502;
    res.status(status).json({ error: msg, code: status === 404 ? "NOT_CONNECTED" : "YOUTUBE_COMMENTS_ERROR" });
  }
});

const commentReplySchema = z.object({
  parentCommentId: z.string().min(3).max(200),
  replyText: z.string().min(1).max(2000),
  ownerApproved: z.boolean(),
});

sakibProtectedRouter.post("/api/youtube/comments/reply", async (req: AuthedRequest, res) => {
  const parsed = commentReplySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid reply payload.", details: parsed.error.flatten() });
    return;
  }
  if (!parsed.data.ownerApproved) {
    res.status(403).json({
      replied: false,
      code: "APPROVAL_REQUIRED",
      error: "Owner approval is required before posting public YouTube comment replies.",
    });
    return;
  }
  try {
    const result = await postYouTubeCommentReply(
      req.uid!,
      parsed.data.parentCommentId,
      parsed.data.replyText.trim()
    );
    res.status(201).json({ replied: true, replyId: result.replyId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to post YouTube comment reply.";
    const status = msg.includes("No YouTube account") ? 404 : 502;
    res.status(status).json({ replied: false, error: msg });
  }
});

const renderVideoSchema = z.object({
  videoId: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  format: z.enum(["Short", "Long-form"]).default("Short"),
  language: z.enum(["Bengali", "English", "Mixed BN-EN"]).default("Bengali"),
  includeVoiceover: z.boolean().default(true),
});

sakibProtectedRouter.post("/api/videos/render", async (req: AuthedRequest, res) => {
  const parsed = renderVideoSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid render payload.", details: parsed.error.flatten() });
    return;
  }
  const diag = getProviderDiagnostics();
  const missingEnv: string[] = [];
  if (!diag.videoProviderConfigured) missingEnv.push(...diag.videoProviderMissingEnv);
  if (parsed.data.includeVoiceover && !diag.voiceProviderConfigured) missingEnv.push(...diag.voiceProviderMissingEnv);
  if (!diag.storageBucketConfigured) missingEnv.push(...diag.storageMissingEnv);
  if (missingEnv.length > 0) {
    const uniqueMissing = Array.from(new Set(missingEnv));
    res.status(503).json({
      queued: false,
      code: "PROVIDER_NOT_CONFIGURED",
      missingEnv: uniqueMissing,
      error: `Missing required environment variable(s) on Render: ${uniqueMissing.join(", ")}.`,
    });
    return;
  }
  const settingsSnap = await db.collection("users").doc(req.uid!).collection("settings").doc("agent").get();
  const settings = settingsSnap.data();
  if (settings?.emergencyStopped || settings?.paused) {
    res.status(409).json({
      queued: false,
      code: settings?.emergencyStopped ? "EMERGENCY_STOP_ACTIVE" : "AGENT_PAUSED",
      error: settings?.emergencyStopped
        ? "Emergency Stop is active. Re-arm the agent before rendering."
        : "Agent is paused. Resume before rendering.",
    });
    return;
  }
  try {
    const taskRef = await db.collection("users").doc(req.uid!).collection("tasks").add({
      userId: req.uid!,
      module: "VIDEO_PRODUCTION",
      title: `Render MP4: ${parsed.data.title}`.slice(0, 240),
      description: `${parsed.data.format} • ${parsed.data.language}`,
      status: "PENDING",
      errorMessage: "",
      outputRef: "",
      requiresApproval: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const queue = getAutomationQueue();
    const dedupeId = buildDedupeJobId(req.uid!, "video_render", parsed.data.videoId);
    const job = await queue.add(
      "video_render",
      {
        uid: req.uid!,
        jobType: "video_render",
        videoId: parsed.data.videoId,
        taskId: taskRef.id,
        topic: parsed.data.title,
        format: parsed.data.format,
        language: parsed.data.language,
        timezone: String(settings?.timezone || "Asia/Dhaka"),
        requestedAt: new Date().toISOString(),
      },
      dedupeId ? { jobId: dedupeId } : undefined
    );
    await writeAuditLog(req.uid!, "Video Render", "Enqueued FFmpeg render job", `${parsed.data.title} (#${job.id})`);
    res.status(202).json({ queued: true, jobId: job.id, taskId: taskRef.id });
  } catch (err) {
    res.status(503).json({
      queued: false,
      code: "REDIS_UNAVAILABLE",
      error: `Redis/BullMQ queue unavailable: ${err instanceof Error ? err.message : "connection failed"}`,
    });
  }
});

const uploadVideoSchema = z.object({
  videoId: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  ownerApproved: z.boolean().default(false),
  privacyStatus: z.enum(["private", "unlisted", "public"]).default("private"),
  publishAtIso: z.string().max(64).optional(),
});

sakibProtectedRouter.post("/api/videos/upload", async (req: AuthedRequest, res) => {
  const parsed = uploadVideoSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid upload payload.", details: parsed.error.flatten() });
    return;
  }
  const settingsSnap = await db.collection("users").doc(req.uid!).collection("settings").doc("agent").get();
  const settings = settingsSnap.data();
  if (settings?.emergencyStopped || settings?.paused) {
    res.status(409).json({
      uploaded: false,
      code: settings?.emergencyStopped ? "EMERGENCY_STOP_ACTIVE" : "AGENT_PAUSED",
      error: settings?.emergencyStopped
        ? "Emergency Stop is active. Publishing is blocked."
        : "Agent is paused. Resume before publishing.",
    });
    return;
  }
  if (!parsed.data.ownerApproved && !isAutopilotMode(settings?.approvalMode)) {
    res.status(403).json({
      uploaded: false,
      code: "APPROVAL_REQUIRED",
      error: "Current operating mode requires explicit owner approval before uploading to YouTube.",
    });
    return;
  }
  const videoDoc = await db.collection("users").doc(req.uid!).collection("videos").doc(parsed.data.videoId).get();
  if (!videoDoc.exists) {
    res.status(404).json({ uploaded: false, code: "VIDEO_NOT_FOUND", error: "Video project not found in Firestore." });
    return;
  }
  const videoData = videoDoc.data()!;
  if (videoData.youtubeVideoId) {
    res.status(409).json({
      uploaded: false,
      code: "DUPLICATE_BLOCKED",
      error: `Duplicate upload blocked: already published as https://youtu.be/${videoData.youtubeVideoId}`,
    });
    return;
  }
  const tokenSnap = await db.collection("server_oauth_tokens").doc(req.uid!).get();
  if (!tokenSnap.exists) {
    res.status(404).json({
      uploaded: false,
      code: "NOT_CONNECTED",
      error: "No YouTube account connected via OAuth 2.0 on backend.",
    });
    return;
  }
  const diag = getProviderDiagnostics();
  if (!diag.storageBucketConfigured) {
    res.status(503).json({
      uploaded: false,
      code: "PROVIDER_NOT_CONFIGURED",
      missingEnv: diag.storageMissingEnv,
      error: "Missing FIREBASE_STORAGE_BUCKET on Render. Cannot retrieve verified MP4 artifact for upload.",
    });
    return;
  }
  const artifactDoc = await db.collection("server_render_artifacts").doc(parsed.data.videoId).get();
  if (!artifactDoc.exists || !artifactDoc.data()?.storagePath) {
    res.status(422).json({
      uploaded: false,
      code: "ARTIFACT_MISSING",
      error: "No verified rendered MP4 artifact found in Cloud Storage for this video project. Render it first.",
    });
    return;
  }
  try {
    const taskRef = await db.collection("users").doc(req.uid!).collection("tasks").add({
      userId: req.uid!,
      module: "PUBLISHING",
      title: `Upload to YouTube: ${parsed.data.title}`.slice(0, 240),
      description: parsed.data.publishAtIso ? `Scheduled UTC: ${parsed.data.publishAtIso}` : `Privacy: ${parsed.data.privacyStatus}`,
      status: "PENDING",
      errorMessage: "",
      outputRef: "",
      requiresApproval: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const queue = getAutomationQueue();
    const dedupeId = buildDedupeJobId(req.uid!, "youtube_upload", parsed.data.videoId);
    const job = await queue.add(
      "youtube_upload",
      {
        uid: req.uid!,
        jobType: "youtube_upload",
        videoId: parsed.data.videoId,
        taskId: taskRef.id,
        topic: parsed.data.title,
        privacyStatus: parsed.data.privacyStatus,
        scheduledIso: parsed.data.publishAtIso,
        ownerApproved: parsed.data.ownerApproved,
        timezone: String(settings?.timezone || "Asia/Dhaka"),
        requestedAt: new Date().toISOString(),
      },
      dedupeId ? { jobId: dedupeId } : undefined
    );
    await writeAuditLog(req.uid!, "YouTube Upload", "Queued upload job", `${parsed.data.title} (#${job.id})`);
    res.status(202).json({ queued: true, jobId: job.id, taskId: taskRef.id });
  } catch (err) {
    res.status(503).json({
      uploaded: false,
      code: "REDIS_UNAVAILABLE",
      error: `Redis/BullMQ queue unavailable: ${err instanceof Error ? err.message : "connection failed"}`,
    });
  }
});

// ── 2. THUMBNAIL PERSISTENT STORAGE (FIREBASE CLOUD STORAGE) ──
const thumbnailUploadSchema = z.object({
  videoId: z.string().max(128).optional(),
  prompt: z.string().min(1).max(2000),
  aspectRatio: z.enum(["16:9", "9:16"]),
  style: z.string().max(100),
  headlineText: z.string().max(160).optional(),
  imageBase64: z.string().max(8_000_000).optional(),
});

sakibProtectedRouter.post("/api/thumbnails/register", async (req: AuthedRequest, res) => {
  const parsed = thumbnailUploadSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid thumbnail payload.", details: parsed.error.flatten() });
    return;
  }
  const bucketName = process.env.FIREBASE_STORAGE_BUCKET?.trim();
  if (!bucketName) {
    res.status(503).json({
      stored: false,
      error: "FIREBASE_STORAGE_BUCKET is not set on Render. Add it to persist 1280×720 PNG thumbnails for automatic YouTube attachment.",
    });
    return;
  }
  if (!parsed.data.imageBase64) {
    res.status(400).json({ stored: false, error: "Provide base64 PNG data in imageBase64." });
    return;
  }
  try {
    const cleanB64 = parsed.data.imageBase64.replace(/^data:image\/png;base64,/, "");
    const buffer = Buffer.from(cleanB64, "base64");
    // Validate PNG magic header (89 50 4E 47)
    if (buffer.length < 32 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
      res.status(400).json({ stored: false, error: "Uploaded file is not a valid PNG image." });
      return;
    }
    const id = crypto.randomUUID();
    const objectPath = `users/${req.uid!}/thumbnails/${id}.png`;
    const file = storage().bucket(bucketName).file(objectPath);
    await file.save(buffer, {
      contentType: "image/png",
      metadata: {
        metadata: {
          uid: req.uid!,
          videoId: parsed.data.videoId || "",
          aspectRatio: parsed.data.aspectRatio,
          style: parsed.data.style,
        },
      },
    });
    const [signedUrl] = await file.getSignedUrl({
      action: "read",
      expires: Date.now() + 7 * 86400_000,
    });
    await db.collection("users").doc(req.uid!).collection("thumbnails").doc(id).set({
      userId: req.uid!,
      videoId: parsed.data.videoId || "",
      prompt: parsed.data.prompt,
      aspectRatio: parsed.data.aspectRatio,
      style: parsed.data.style,
      headlineText: parsed.data.headlineText || "",
      notes: `Stored in gs://${bucketName}/${objectPath}`,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await writeAuditLog(req.uid!, "Thumbnail Storage", "Saved PNG to Cloud Storage", objectPath);
    res.status(201).json({ stored: true, id, objectPath, signedUrl });
  } catch (err) {
    res.status(502).json({ stored: false, error: err instanceof Error ? err.message : "Cloud Storage upload failed." });
  }
});

sakibProtectedRouter.get("/api/thumbnails", async (req: AuthedRequest, res) => {
  try {
    const snap = await db
      .collection("users")
      .doc(req.uid!)
      .collection("thumbnails")
      .orderBy("createdAt", "desc")
      .limit(30)
      .get();
    res.json({
      thumbnails: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Failed to list thumbnails." });
  }
});

// ── 3. 24/7 AUTOMATION QUEUE & CONTROL CENTER ──
const enqueueSchema = z.object({
  jobType: z.enum([
    "trend_research",
    "content_plan",
    "script_generation",
    "video_render",
    "thumbnail_sync",
    "youtube_upload",
    "analytics_sync",
  ]),
  videoId: z.string().max(128).optional(),
  topic: z.string().max(300).optional(),
  format: z.enum(["Short", "Long-form"]).optional(),
  language: z.enum(["Bengali", "English", "Mixed BN-EN"]).optional(),
  cronPattern: z
    .string()
    .max(64)
    .regex(/^[0-9*,/\-\s]+$/, "Invalid cron expression characters.")
    .optional(),
  timezone: z.string().max(64).default("Asia/Dhaka"),
});

sakibProtectedRouter.post("/api/jobs/enqueue", async (req: AuthedRequest, res) => {
  const parsed = enqueueSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid job payload", details: parsed.error.flatten() });
    return;
  }
  const settingsSnap = await db.collection("users").doc(req.uid!).collection("settings").doc("agent").get();
  const settings = settingsSnap.data();
  if (settings?.emergencyStopped || settings?.paused) {
    res.status(409).json({
      error: settings?.emergencyStopped
        ? "Emergency Stop is active. Re-arm the agent before queueing jobs."
        : "Agent is paused. Resume before queueing jobs.",
    });
    return;
  }
  try {
    const queue = getAutomationQueue();
    const job = await queue.add(
      parsed.data.jobType,
      {
        uid: req.uid!,
        jobType: parsed.data.jobType,
        videoId: parsed.data.videoId,
        topic: parsed.data.topic,
        format: parsed.data.format,
        language: parsed.data.language,
        timezone: parsed.data.timezone,
        requestedAt: new Date().toISOString(),
      },
      parsed.data.cronPattern
        ? { repeat: { pattern: parsed.data.cronPattern, tz: parsed.data.timezone } }
        : undefined
    );
    await db.collection("users").doc(req.uid!).collection("tasks").add({
      userId: req.uid!,
      module: parsed.data.jobType.toUpperCase().slice(0, 80),
      title: `Backend Job: ${parsed.data.jobType}`,
      description: parsed.data.topic || `Scheduled in ${parsed.data.timezone}`,
      status: "PENDING",
      errorMessage: "",
      outputRef: `bullmq:${job.id}`,
      requiresApproval: !isAutopilotMode(settings?.approvalMode),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await writeAuditLog(req.uid!, "Scheduler", `Enqueued ${parsed.data.jobType}`, `Job ID: ${job.id} (${parsed.data.timezone})`);
    res.status(202).json({ enqueued: true, jobId: job.id, jobType: parsed.data.jobType });
  } catch (err) {
    res.status(503).json({
      error: `Redis/BullMQ queue unavailable on Render: ${err instanceof Error ? err.message : "connection failed"}`,
    });
  }
});

sakibProtectedRouter.get("/api/jobs", async (req: AuthedRequest, res) => {
  try {
    const queue = getAutomationQueue();
    const [states, counts] = await Promise.all([
      queue.getJobs(["waiting", "active", "delayed", "completed", "failed"], 0, 50),
      getQueueHealthCounts(),
    ]);
    const mine = states
      .filter((j) => j.data.uid === req.uid)
      .map((j) => ({
        id: j.id,
        jobType: j.data.jobType,
        topic: j.data.topic || "",
        timezone: j.data.timezone || "Asia/Dhaka",
        attemptsMade: j.attemptsMade,
        failedReason: j.failedReason || "",
        processedOn: j.processedOn || null,
        finishedOn: j.finishedOn || null,
      }));
    res.json({ jobs: mine, counts });
  } catch (err) {
    res.status(503).json({ error: err instanceof Error ? err.message : "Queue read failed." });
  }
});

sakibProtectedRouter.post("/api/jobs/:jobId/retry", async (req: AuthedRequest, res) => {
  try {
    const ok = await retryUserJob(req.uid!, String(req.params.jobId || ""));
    if (!ok) {
      res.status(404).json({ retried: false, error: "Job not found or not owned by current user." });
      return;
    }
    await writeAuditLog(req.uid!, "Scheduler", "Retried BullMQ job", String(req.params.jobId));
    res.json({ retried: true, jobId: req.params.jobId });
  } catch (err) {
    res.status(503).json({ retried: false, error: err instanceof Error ? err.message : "Retry failed." });
  }
});

sakibProtectedRouter.delete("/api/jobs/:jobId", async (req: AuthedRequest, res) => {
  try {
    const ok = await removeUserJob(req.uid!, String(req.params.jobId || ""));
    if (!ok) {
      res.status(404).json({ deleted: false, error: "Job not found or not owned by current user." });
      return;
    }
    await writeAuditLog(req.uid!, "Scheduler", "Removed BullMQ job", String(req.params.jobId), "WARN");
    res.json({ deleted: true, jobId: req.params.jobId });
  } catch (err) {
    res.status(503).json({ deleted: false, error: err instanceof Error ? err.message : "Delete failed." });
  }
});

sakibProtectedRouter.post("/api/control/pause", async (req: AuthedRequest, res) => {
  const paused = Boolean(req.body?.paused);
  await db.collection("users").doc(req.uid!).collection("settings").doc("agent").set(
    { paused, updatedAt: serverTimestamp() },
    { merge: true }
  );
  if (isRedisConfigured()) {
    try {
      const queue = getAutomationQueue();
      if (paused) await queue.pause();
      else await queue.resume();
    } catch {
      // Redis optional when updating Firestore state
    }
  }
  await writeAuditLog(req.uid!, "Control", paused ? "Backend queue paused" : "Backend queue resumed", "", paused ? "WARN" : "INFO");
  res.json({ paused });
});

sakibProtectedRouter.post("/api/control/emergency-stop", async (req: AuthedRequest, res) => {
  const stop = Boolean(req.body?.emergencyStopped);
  await db.collection("users").doc(req.uid!).collection("settings").doc("agent").set(
    { emergencyStopped: stop, paused: stop, updatedAt: serverTimestamp() },
    { merge: true }
  );
  if (stop && isRedisConfigured()) {
    try {
      await getAutomationQueue().pause();
    } catch {
      // Redis optional when updating Firestore state
    }
  }
  await writeAuditLog(req.uid!, "Security", stop ? "EMERGENCY STOP (Backend)" : "Emergency Stop Cleared", "", stop ? "ERROR" : "INFO");
  res.json({ emergencyStopped: stop });
});

// ── 4. HONEST COMMUNITY POSTING API ENDPOINT ──
const communitySchema = z.object({
  postType: z.enum(["Text", "Poll", "Image Post"]),
  content: z.string().min(1).max(4000),
  pollOptions: z.array(z.string().max(120)).max(6).optional(),
});

sakibProtectedRouter.post("/api/community/publish", async (req: AuthedRequest, res) => {
  const parsed = communitySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid community post payload." });
    return;
  }
  await writeAuditLog(
    req.uid!,
    "Community API",
    "Official API restriction enforced",
    `Blocked automated ${parsed.data.postType} publish because YouTube Data API v3 does not expose public Community Tab write endpoints.`,
    "WARN"
  );
  res.status(501).json({
    published: false,
    code: "YOUTUBE_COMMUNITY_API_UNSUPPORTED",
    error:
      "YouTube Data API v3 does not offer an official public endpoint to create or schedule Community Tab text posts, polls, or image posts for standard Google Cloud accounts. Drafts remain saved in Firestore for manual posting in YouTube Studio.",
  });
});
