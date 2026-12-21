import crypto from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import { google } from "googleapis";
import { z } from "zod";
import { escapeHtml } from "./crypto";
import { checkFfmpegAvailable } from "./ffmpeg";
import { db, serverTimestamp, storage, writeAuditLog } from "./firebase";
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

export interface AuthenticatedUser {
  uid: string;
  email?: string;
}

export interface SakibHttpOptions {
  /** Optional body limit override (default 10 MB for base64 PNG thumbnails). */
  maxBodyBytes?: number;
  /** Optional CORS origin allowlist helper from existing server.mjs */
  applyCorsHeaders?: (req: IncomingMessage, res: ServerResponse) => void;
}

function isAutopilotMode(mode?: string): boolean {
  const m = String(mode || "").trim().toLowerCase();
  return m === "full autopilot mode" || m === "autopilot";
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
  });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error("Request body exceeds maximum allowed size."), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(Object.assign(new Error("JSON request body must be an object."), { statusCode: 400 }));
        }
      } catch {
        reject(Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export function getProviderDiagnostics() {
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
 * Real SAKIB AI module health status — merge into MYRAA's existing GET /health response
 * without removing or altering any existing MYRAA health fields.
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
    communityPublishSupported: false,
  };
}

const commentReplySchema = z.object({
  parentCommentId: z.string().min(3).max(200),
  replyText: z.string().min(1).max(2000),
  ownerApproved: z.boolean(),
});

const saveScriptSchema = z.object({
  title: z.string().min(1).max(240),
  topic: z.string().min(1).max(400),
  format: z.enum(["Short", "Long-form"]).default("Short"),
  language: z.enum(["Bengali", "English", "Mixed BN-EN"]).default("Bengali"),
  hook: z.string().max(1900).optional(),
  narrationScript: z.string().min(1).max(19500),
  sceneBreakdown: z.string().max(14500).optional(),
  visualPrompts: z.string().max(9800).optional(),
  subtitleText: z.string().max(9800).optional(),
  audioInstructions: z.string().max(3800).optional(),
  estimatedDurationSec: z.number().int().min(10).max(7200).default(55),
});

const renderVideoSchema = z.object({
  videoId: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  format: z.enum(["Short", "Long-form"]).default("Short"),
  language: z.enum(["Bengali", "English", "Mixed BN-EN"]).default("Bengali"),
  includeVoiceover: z.boolean().default(true),
});

const uploadVideoSchema = z.object({
  videoId: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  ownerApproved: z.boolean().default(false),
  privacyStatus: z.enum(["private", "unlisted", "public"]).default("private"),
  publishAtIso: z.string().max(64).optional(),
});

const thumbnailUploadSchema = z.object({
  videoId: z.string().max(128).optional(),
  prompt: z.string().min(1).max(2000),
  aspectRatio: z.enum(["16:9", "9:16"]),
  style: z.string().max(100),
  headlineText: z.string().max(160).optional(),
  imageBase64: z.string().max(8_000_000).optional(),
});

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

const communitySchema = z.object({
  postType: z.enum(["Text", "Poll", "Image Post"]),
  content: z.string().min(1).max(4000),
  pollOptions: z.array(z.string().max(120)).max(6).optional(),
});

/**
 * Checks whether a pathname belongs to the protected SAKIB AI API surface.
 */
export function isSakibProtectedPath(pathname: string): boolean {
  return (
    pathname === "/api/sakib/status" ||
    pathname === "/api/providers/status" ||
    pathname === "/api/oauth/youtube/start" ||
    pathname === "/api/oauth/youtube/disconnect" ||
    pathname.startsWith("/api/youtube/") ||
    pathname.startsWith("/api/scripts/") ||
    pathname.startsWith("/api/videos/") ||
    pathname === "/api/thumbnails" ||
    pathname === "/api/thumbnails/register" ||
    pathname === "/api/jobs" ||
    pathname.startsWith("/api/jobs/") ||
    pathname === "/api/control/pause" ||
    pathname === "/api/control/emergency-stop" ||
    pathname === "/api/community/publish"
  );
}

/**
 * PUBLIC handler — call inside http.createServer() BEFORE MYRAA's verifyAuth(req)!
 * Handles ONLY Google's YouTube OAuth redirect callback (`GET /api/oauth/youtube/callback`)
 * with strict HMAC state verification. Returns `true` if handled, `false` otherwise.
 */
export async function handleSakibPublicRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  if (req.method !== "GET" || url.pathname !== "/api/oauth/youtube/callback") {
    return false;
  }

  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const error = url.searchParams.get("error") || "";

  if (error) {
    sendHtml(res, 400, `YouTube authorization cancelled or denied: ${escapeHtml(error)}`);
    return true;
  }
  if (!code || !state) {
    sendHtml(res, 400, "Missing OAuth code or state parameter.");
    return true;
  }

  try {
    await handleOAuthCallback(code, state);
    const deepLink = process.env.APP_DEEP_LINK_REDIRECT || "sakibai://oauth/youtube";
    const safeDeepLink = deepLink.startsWith("sakibai://") ? escapeHtml(deepLink) : "sakibai://oauth/youtube";
    sendHtml(
      res,
      200,
      `<!DOCTYPE html><html><body style="background:#070B1A;color:#F1F5FF;font-family:sans-serif;text-align:center;padding:48px;">
      <h2>YouTube Account Connected</h2>
      <p>Your OAuth tokens are encrypted on myraa-super-brain-backend.</p>
      <p><a href="${safeDeepLink}?status=connected" style="color:#22D3EE;">Return to SAKIB AI App</a></p>
      </body></html>`
    );
  } catch (err) {
    sendHtml(res, 400, `OAuth callback failed: ${escapeHtml(err instanceof Error ? err.message : "Error")}`);
  }
  return true;
}

/**
 * PROTECTED handler — call inside http.createServer() AFTER MYRAA's verifyAuth(req) succeeds!
 * Pass `authUser` returned by MYRAA's existing verifyAuth(req); all operations are scoped to `authUser.uid`.
 * Returns `true` if the request matched a SAKIB route, `false` to fall through to MYRAA's own routes.
 */
export async function handleSakibProtectedRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  authUser: AuthenticatedUser,
  options: SakibHttpOptions = {}
): Promise<boolean> {
  const method = (req.method || "GET").toUpperCase();
  const pathname = url.pathname;

  if (!isSakibProtectedPath(pathname)) {
    return false;
  }
  if (!authUser?.uid) {
    sendJson(res, 401, { error: "Authenticated user UID is required.", errorCode: "FIREBASE_AUTH_REQUIRED" });
    return true;
  }

  const uid = authUser.uid;
  const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  if (options.applyCorsHeaders) {
    options.applyCorsHeaders(req, res);
  }

  try {
    // ── STATUS & PROVIDER DIAGNOSTICS ──
    if (method === "GET" && pathname === "/api/sakib/status") {
      const [meta, queueCounts] = await Promise.all([
        getSakibHealthMetadata(),
        getQueueHealthCounts(),
      ]);
      sendJson(res, 200, { ...meta, queueCounts, uid, timestampEpochMs: Date.now() });
      return true;
    }

    if (method === "GET" && pathname === "/api/providers/status") {
      const ffmpegAvailable = await checkFfmpegAvailable();
      sendJson(res, 200, {
        ffmpegAvailable,
        ...getProviderDiagnostics(),
        communityPublishSupported: false,
        communityPublishReason: "YouTube Data API v3 does not expose public Community Tab write endpoints.",
      });
      return true;
    }

    // ── YOUTUBE OAUTH 2.0 ──
    if (method === "POST" && pathname === "/api/oauth/youtube/start") {
      if (!isOAuthConfigured()) {
        sendJson(res, 503, {
          error:
            "Google OAuth 2.0 credentials are missing on Render. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_URI, and TOKEN_ENCRYPTION_KEY.",
          missingEnv: getOAuthMissingEnvVars(),
        });
        return true;
      }
      const authUrl = buildYouTubeAuthUrl(uid);
      sendJson(res, 200, { authUrl, scopes: YOUTUBE_SCOPES });
      return true;
    }

    if (method === "POST" && pathname === "/api/oauth/youtube/disconnect") {
      await disconnectAndRevoke(uid);
      sendJson(res, 200, { disconnected: true });
      return true;
    }

    // ── YOUTUBE CHANNEL, ANALYTICS, TRENDS, VIDEOS & COMMENTS ──
    if (method === "GET" && pathname === "/api/youtube/channel") {
      try {
        const data = await fetchLiveChannelAndAnalytics(uid);
        sendJson(res, 200, data);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to fetch YouTube channel.";
        sendJson(res, msg.includes("No YouTube account") ? 404 : 502, { connected: false, error: msg });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/youtube/trends") {
      try {
        const region = (url.searchParams.get("region") || "BD").toUpperCase().slice(0, 2);
        const { client } = await getAuthorizedClient(uid);
        const yt = google.youtube({ version: "v3", auth: client });
        const response = await yt.videos.list({
          part: ["snippet", "statistics"],
          chart: "mostPopular",
          regionCode: region,
          maxResults: 15,
        });
        sendJson(res, 200, {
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
        sendJson(res, 502, { error: err instanceof Error ? err.message : "YouTube Trends request failed." });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/youtube/videos") {
      try {
        const maxResults = Number(url.searchParams.get("maxResults") || 20);
        const videos = await fetchChannelVideos(uid, maxResults);
        sendJson(res, 200, { videos });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to fetch YouTube videos.";
        const status = msg.includes("No YouTube account") ? 404 : 502;
        sendJson(res, status, { error: msg, code: status === 404 ? "NOT_CONNECTED" : "YOUTUBE_API_ERROR" });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/youtube/comments") {
      try {
        const maxResults = Number(url.searchParams.get("maxResults") || 20);
        const comments = await fetchChannelComments(uid, maxResults);
        sendJson(res, 200, { comments });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to fetch YouTube comments.";
        const status = msg.includes("No YouTube account") ? 404 : 502;
        sendJson(res, status, { error: msg, code: status === 404 ? "NOT_CONNECTED" : "YOUTUBE_COMMENTS_ERROR" });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/youtube/comments/reply") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = commentReplySchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid reply payload.", details: parsed.error.flatten() });
        return true;
      }
      if (!parsed.data.ownerApproved) {
        sendJson(res, 403, {
          replied: false,
          code: "APPROVAL_REQUIRED",
          error: "Owner approval is required before posting public YouTube comment replies.",
        });
        return true;
      }
      try {
        const result = await postYouTubeCommentReply(
          uid,
          parsed.data.parentCommentId,
          parsed.data.replyText.trim()
        );
        sendJson(res, 201, { replied: true, replyId: result.replyId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to post YouTube comment reply.";
        sendJson(res, msg.includes("No YouTube account") ? 404 : 502, { replied: false, error: msg });
      }
      return true;
    }

    // ── SCRIPT PERSISTENCE ──
    if (method === "POST" && pathname === "/api/scripts/save") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = saveScriptSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid script payload.", details: parsed.error.flatten() });
        return true;
      }
      const ref = await db.collection("users").doc(uid).collection("scripts").add({
        userId: uid,
        title: parsed.data.title,
        topic: parsed.data.topic,
        format: parsed.data.format,
        language: parsed.data.language,
        hook: parsed.data.hook || "",
        narrationScript: parsed.data.narrationScript,
        sceneBreakdown: parsed.data.sceneBreakdown || "",
        visualPrompts: parsed.data.visualPrompts || "",
        subtitleText: parsed.data.subtitleText || "",
        audioInstructions: parsed.data.audioInstructions || "",
        estimatedDurationSec: parsed.data.estimatedDurationSec,
        status: "DRAFT",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await writeAuditLog(uid, "Script Writer", "Saved script via backend API", parsed.data.title);
      sendJson(res, 201, { saved: true, scriptId: ref.id });
      return true;
    }

    // ── VIDEO RENDER & UPLOAD GATES ──
    if (method === "POST" && pathname === "/api/videos/render") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = renderVideoSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid render payload.", details: parsed.error.flatten() });
        return true;
      }
      const diag = getProviderDiagnostics();
      const missingEnv: string[] = [];
      if (!diag.videoProviderConfigured) missingEnv.push(...diag.videoProviderMissingEnv);
      if (parsed.data.includeVoiceover && !diag.voiceProviderConfigured) missingEnv.push(...diag.voiceProviderMissingEnv);
      if (!diag.storageBucketConfigured) missingEnv.push(...diag.storageMissingEnv);
      if (missingEnv.length > 0) {
        const uniqueMissing = Array.from(new Set(missingEnv));
        sendJson(res, 503, {
          queued: false,
          code: "PROVIDER_NOT_CONFIGURED",
          missingEnv: uniqueMissing,
          error: `Missing required environment variable(s) on Render: ${uniqueMissing.join(", ")}.`,
        });
        return true;
      }
      const settingsSnap = await db.collection("users").doc(uid).collection("settings").doc("agent").get();
      const settings = settingsSnap.data();
      if (settings?.emergencyStopped || settings?.paused) {
        sendJson(res, 409, {
          queued: false,
          code: settings?.emergencyStopped ? "EMERGENCY_STOP_ACTIVE" : "AGENT_PAUSED",
          error: settings?.emergencyStopped
            ? "Emergency Stop is active. Re-arm the agent before rendering."
            : "Agent is paused. Resume before rendering.",
        });
        return true;
      }
      const taskRef = await db.collection("users").doc(uid).collection("tasks").add({
        userId: uid,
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
      const dedupeId = buildDedupeJobId(uid, "video_render", parsed.data.videoId);
      const job = await queue.add(
        "video_render",
        {
          uid,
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
      await writeAuditLog(uid, "Video Render", "Enqueued FFmpeg render job", `${parsed.data.title} (#${job.id})`);
      sendJson(res, 202, { queued: true, jobId: job.id, taskId: taskRef.id });
      return true;
    }

    if (method === "POST" && pathname === "/api/videos/upload") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = uploadVideoSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid upload payload.", details: parsed.error.flatten() });
        return true;
      }
      const settingsSnap = await db.collection("users").doc(uid).collection("settings").doc("agent").get();
      const settings = settingsSnap.data();
      if (settings?.emergencyStopped || settings?.paused) {
        sendJson(res, 409, {
          uploaded: false,
          code: settings?.emergencyStopped ? "EMERGENCY_STOP_ACTIVE" : "AGENT_PAUSED",
          error: settings?.emergencyStopped
            ? "Emergency Stop is active. Publishing is blocked."
            : "Agent is paused. Resume before publishing.",
        });
        return true;
      }
      if (!parsed.data.ownerApproved && !isAutopilotMode(settings?.approvalMode)) {
        sendJson(res, 403, {
          uploaded: false,
          code: "APPROVAL_REQUIRED",
          error: "Current operating mode requires explicit owner approval before uploading to YouTube.",
        });
        return true;
      }
      const videoDoc = await db.collection("users").doc(uid).collection("videos").doc(parsed.data.videoId).get();
      if (!videoDoc.exists) {
        sendJson(res, 404, { uploaded: false, code: "VIDEO_NOT_FOUND", error: "Video project not found in Firestore." });
        return true;
      }
      const videoData = videoDoc.data()!;
      if (videoData.youtubeVideoId) {
        sendJson(res, 409, {
          uploaded: false,
          code: "DUPLICATE_BLOCKED",
          error: `Duplicate upload blocked: already published as https://youtu.be/${videoData.youtubeVideoId}`,
        });
        return true;
      }
      const tokenSnap = await db.collection("server_oauth_tokens").doc(uid).get();
      if (!tokenSnap.exists) {
        sendJson(res, 404, {
          uploaded: false,
          code: "NOT_CONNECTED",
          error: "No YouTube account connected via OAuth 2.0 on backend.",
        });
        return true;
      }
      const diag = getProviderDiagnostics();
      if (!diag.storageBucketConfigured) {
        sendJson(res, 503, {
          uploaded: false,
          code: "PROVIDER_NOT_CONFIGURED",
          missingEnv: diag.storageMissingEnv,
          error: "Missing FIREBASE_STORAGE_BUCKET on Render. Cannot retrieve verified MP4 artifact for upload.",
        });
        return true;
      }
      const artifactDoc = await db.collection("server_render_artifacts").doc(parsed.data.videoId).get();
      if (!artifactDoc.exists || !artifactDoc.data()?.storagePath) {
        sendJson(res, 422, {
          uploaded: false,
          code: "ARTIFACT_MISSING",
          error: "No verified rendered MP4 artifact found in Cloud Storage for this video project. Render it first.",
        });
        return true;
      }
      const taskRef = await db.collection("users").doc(uid).collection("tasks").add({
        userId: uid,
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
      const dedupeId = buildDedupeJobId(uid, "youtube_upload", parsed.data.videoId);
      const job = await queue.add(
        "youtube_upload",
        {
          uid,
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
      await writeAuditLog(uid, "YouTube Upload", "Queued upload job", `${parsed.data.title} (#${job.id})`);
      sendJson(res, 202, { queued: true, jobId: job.id, taskId: taskRef.id });
      return true;
    }

    // ── THUMBNAILS (FIREBASE CLOUD STORAGE) ──
    if (method === "POST" && pathname === "/api/thumbnails/register") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = thumbnailUploadSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid thumbnail payload.", details: parsed.error.flatten() });
        return true;
      }
      const bucketName = process.env.FIREBASE_STORAGE_BUCKET?.trim();
      if (!bucketName) {
        sendJson(res, 503, {
          stored: false,
          code: "PROVIDER_NOT_CONFIGURED",
          missingEnv: ["FIREBASE_STORAGE_BUCKET"],
          error: "FIREBASE_STORAGE_BUCKET is not set on Render. Add it to persist 1280×720 PNG thumbnails for automatic YouTube attachment.",
        });
        return true;
      }
      if (!parsed.data.imageBase64) {
        sendJson(res, 400, { stored: false, error: "Provide base64 PNG data in imageBase64." });
        return true;
      }
      const cleanB64 = parsed.data.imageBase64.replace(/^data:image\/png;base64,/, "");
      const buffer = Buffer.from(cleanB64, "base64");
      if (buffer.length < 32 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
        sendJson(res, 400, { stored: false, error: "Uploaded file is not a valid PNG image." });
        return true;
      }
      const id = crypto.randomUUID();
      const objectPath = `users/${uid}/thumbnails/${id}.png`;
      const file = storage().bucket(bucketName).file(objectPath);
      await file.save(buffer, {
        contentType: "image/png",
        metadata: {
          metadata: {
            uid,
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
      await db.collection("users").doc(uid).collection("thumbnails").doc(id).set({
        userId: uid,
        videoId: parsed.data.videoId || "",
        prompt: parsed.data.prompt,
        aspectRatio: parsed.data.aspectRatio,
        style: parsed.data.style,
        headlineText: parsed.data.headlineText || "",
        notes: `Stored in gs://${bucketName}/${objectPath}`,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await writeAuditLog(uid, "Thumbnail Storage", "Saved PNG to Cloud Storage", objectPath);
      sendJson(res, 201, { stored: true, id, objectPath, signedUrl });
      return true;
    }

    if (method === "GET" && pathname === "/api/thumbnails") {
      const snap = await db
        .collection("users")
        .doc(uid)
        .collection("thumbnails")
        .orderBy("createdAt", "desc")
        .limit(30)
        .get();
      sendJson(res, 200, { thumbnails: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
      return true;
    }

    // ── PERSISTENT BULLMQ JOBS & CONTROLS ──
    if (method === "POST" && pathname === "/api/jobs/enqueue") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = enqueueSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid job payload", details: parsed.error.flatten() });
        return true;
      }
      const settingsSnap = await db.collection("users").doc(uid).collection("settings").doc("agent").get();
      const settings = settingsSnap.data();
      if (settings?.emergencyStopped || settings?.paused) {
        sendJson(res, 409, {
          error: settings?.emergencyStopped
            ? "Emergency Stop is active. Re-arm the agent before queueing jobs."
            : "Agent is paused. Resume before queueing jobs.",
        });
        return true;
      }
      const taskRef = await db.collection("users").doc(uid).collection("tasks").add({
        userId: uid,
        module: parsed.data.jobType.toUpperCase().slice(0, 80),
        title: `Backend Job: ${parsed.data.jobType}`,
        description: parsed.data.topic || `Scheduled in ${parsed.data.timezone}`,
        status: "PENDING",
        errorMessage: "",
        outputRef: "",
        requiresApproval: !isAutopilotMode(settings?.approvalMode),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const queue = getAutomationQueue();
      const dedupeId = buildDedupeJobId(uid, parsed.data.jobType, parsed.data.videoId, parsed.data.cronPattern);
      const job = await queue.add(
        parsed.data.jobType,
        {
          uid,
          jobType: parsed.data.jobType,
          videoId: parsed.data.videoId,
          taskId: taskRef.id,
          topic: parsed.data.topic,
          format: parsed.data.format,
          language: parsed.data.language,
          timezone: parsed.data.timezone,
          requestedAt: new Date().toISOString(),
        },
        parsed.data.cronPattern
          ? { repeat: { pattern: parsed.data.cronPattern, tz: parsed.data.timezone } }
          : dedupeId
            ? { jobId: dedupeId }
            : undefined
      );
      await writeAuditLog(uid, "Scheduler", `Enqueued ${parsed.data.jobType}`, `Job ID: ${job.id} (${parsed.data.timezone})`);
      sendJson(res, 202, { enqueued: true, jobId: job.id, taskId: taskRef.id, jobType: parsed.data.jobType });
      return true;
    }

    if (method === "GET" && pathname === "/api/jobs") {
      const queue = getAutomationQueue();
      const [states, counts] = await Promise.all([
        queue.getJobs(["waiting", "active", "delayed", "completed", "failed"], 0, 50),
        getQueueHealthCounts(),
      ]);
      const mine = states
        .filter((j) => j.data.uid === uid)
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
      sendJson(res, 200, { jobs: mine, counts });
      return true;
    }

    const retryMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/);
    if (method === "POST" && retryMatch) {
      const jobId = decodeURIComponent(retryMatch[1]);
      const ok = await retryUserJob(uid, jobId);
      if (!ok) {
        sendJson(res, 404, { retried: false, error: "Job not found or not owned by current user." });
        return true;
      }
      await writeAuditLog(uid, "Scheduler", "Retried BullMQ job", jobId);
      sendJson(res, 200, { retried: true, jobId });
      return true;
    }

    const deleteMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (method === "DELETE" && deleteMatch) {
      const jobId = decodeURIComponent(deleteMatch[1]);
      const ok = await removeUserJob(uid, jobId);
      if (!ok) {
        sendJson(res, 404, { deleted: false, error: "Job not found or not owned by current user." });
        return true;
      }
      await writeAuditLog(uid, "Scheduler", "Removed BullMQ job", jobId, "WARN");
      sendJson(res, 200, { deleted: true, jobId });
      return true;
    }

    if (method === "POST" && pathname === "/api/control/pause") {
      const body = await readJsonBody(req, maxBodyBytes);
      const paused = Boolean(body?.paused);
      await db.collection("users").doc(uid).collection("settings").doc("agent").set(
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
      await writeAuditLog(uid, "Control", paused ? "Backend queue paused" : "Backend queue resumed", "", paused ? "WARN" : "INFO");
      sendJson(res, 200, { paused });
      return true;
    }

    if (method === "POST" && pathname === "/api/control/emergency-stop") {
      const body = await readJsonBody(req, maxBodyBytes);
      const stop = Boolean(body?.emergencyStopped);
      await db.collection("users").doc(uid).collection("settings").doc("agent").set(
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
      await writeAuditLog(uid, "Security", stop ? "EMERGENCY STOP (Backend)" : "Emergency Stop Cleared", "", stop ? "ERROR" : "INFO");
      sendJson(res, 200, { emergencyStopped: stop });
      return true;
    }

    // ── HONEST UNSUPPORTED COMMUNITY POSTING API ──
    if (method === "POST" && pathname === "/api/community/publish") {
      const body = await readJsonBody(req, maxBodyBytes);
      const parsed = communitySchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, { error: "Invalid community post payload." });
        return true;
      }
      await writeAuditLog(
        uid,
        "Community API",
        "Official API restriction enforced",
        `Blocked automated ${parsed.data.postType} publish because YouTube Data API v3 does not expose public Community Tab write endpoints.`,
        "WARN"
      ).catch(() => undefined);
      sendJson(res, 501, {
        published: false,
        code: "YOUTUBE_COMMUNITY_API_UNSUPPORTED",
        error:
          "YouTube Data API v3 does not offer an official public endpoint to create or schedule Community Tab text posts, polls, or image posts for standard Google Cloud accounts. Drafts remain saved in Firestore for manual posting in YouTube Studio.",
      });
      return true;
    }

    sendJson(res, 405, { error: `Method ${method} not allowed for ${pathname}.` });
    return true;
  } catch (err) {
    const status =
      typeof (err as { statusCode?: number })?.statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : "SAKIB backend request failed.";
    sendJson(res, status, { error: message });
    return true;
  }
}
