import fs from "fs";
import os from "os";
import path from "path";
import { google } from "googleapis";
import { decryptSecret, encryptSecret, signOAuthState, verifyOAuthState } from "./crypto";
import { db, serverTimestamp, storage, writeAuditLog } from "./firebase";
import { NonRetryableJobError } from "./providers/errors";

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
];

// Backend-only collection (strictly denied from direct client SDK reads/writes in firestore.rules)
const TOKENS_COLLECTION = "server_oauth_tokens";

export function getOAuthMissingEnvVars(): string[] {
  const missing: string[] = [];
  if (!process.env.GOOGLE_OAUTH_CLIENT_ID?.trim()) missing.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()) missing.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (!process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim()) missing.push("GOOGLE_OAUTH_REDIRECT_URI");
  if (!process.env.TOKEN_ENCRYPTION_KEY?.trim()) missing.push("TOKEN_ENCRYPTION_KEY");
  return missing;
}

export function isOAuthConfigured(): boolean {
  return getOAuthMissingEnvVars().length === 0;
}

function createOAuthClient() {
  if (!isOAuthConfigured()) {
    throw new Error(
      "Google OAuth 2.0 is not configured on the backend. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_URI, and TOKEN_ENCRYPTION_KEY."
    );
  }
  return new google.auth.OAuth2(
    process.env.GOOGLE_OAUTH_CLIENT_ID,
    process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    process.env.GOOGLE_OAUTH_REDIRECT_URI
  );
}

export function buildYouTubeAuthUrl(uid: string): string {
  const client = createOAuthClient();
  const statePayload = JSON.stringify({ uid, ts: Date.now() });
  const state = signOAuthState(statePayload);
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: YOUTUBE_SCOPES,
    state,
    include_granted_scopes: true,
  });
}

export async function handleOAuthCallback(code: string, stateToken: string): Promise<string> {
  const rawState = verifyOAuthState(stateToken);
  if (!rawState) throw new Error("Invalid or tampered OAuth state parameter.");
  const parsed = JSON.parse(rawState) as { uid: string; ts: number };
  if (!parsed.uid || Date.now() - parsed.ts > 15 * 60 * 1000) {
    throw new Error("OAuth authorization session expired. Please retry connecting.");
  }

  const client = createOAuthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.access_token) {
    throw new Error("Google did not return an access token.");
  }

  const record: Record<string, unknown> = {
    uid: parsed.uid,
    encryptedAccessToken: encryptSecret(tokens.access_token),
    expiryDateMs: tokens.expiry_date || Date.now() + 3600_000,
    scope: tokens.scope || YOUTUBE_SCOPES.join(" "),
    updatedAt: serverTimestamp(),
  };
  if (tokens.refresh_token) {
    record.encryptedRefreshToken = encryptSecret(tokens.refresh_token);
  }

  await db.collection(TOKENS_COLLECTION).doc(parsed.uid).set(record, { merge: true });
  await writeAuditLog(
    parsed.uid,
    "YouTube OAuth",
    "OAuth authorization completed",
    `Scopes: ${tokens.scope || YOUTUBE_SCOPES.join(" ")}`
  );
  return parsed.uid;
}

export async function getAuthorizedClient(uid: string) {
  const snap = await db.collection(TOKENS_COLLECTION).doc(uid).get();
  if (!snap.exists) {
    throw new Error("No YouTube account connected for this user.");
  }
  const data = snap.data()!;
  const client = createOAuthClient();
  const accessToken = data.encryptedAccessToken ? decryptSecret(data.encryptedAccessToken) : undefined;
  const refreshToken = data.encryptedRefreshToken ? decryptSecret(data.encryptedRefreshToken) : undefined;

  client.setCredentials({
    access_token: accessToken,
    refresh_token: refreshToken,
    expiry_date: typeof data.expiryDateMs === "number" ? data.expiryDateMs : undefined,
  });

  // Automatically persist refreshed tokens encrypted at rest
  client.on("tokens", async (newTokens) => {
    try {
      const update: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (newTokens.access_token) update.encryptedAccessToken = encryptSecret(newTokens.access_token);
      if (newTokens.refresh_token) update.encryptedRefreshToken = encryptSecret(newTokens.refresh_token);
      if (newTokens.expiry_date) update.expiryDateMs = newTokens.expiry_date;
      await db.collection(TOKENS_COLLECTION).doc(uid).set(update, { merge: true });
    } catch (err) {
      console.error("[sakib-oauth] failed to persist refreshed tokens:", err instanceof Error ? err.message : err);
    }
  });

  return { client, scopes: String(data.scope || "") };
}

export async function fetchLiveChannelAndAnalytics(uid: string) {
  const { client, scopes } = await getAuthorizedClient(uid);
  const yt = google.youtube({ version: "v3", auth: client });
  const channelRes = await yt.channels.list({ part: ["snippet", "statistics"], mine: true });
  const item = channelRes.data.items?.[0];
  if (!item) throw new Error("No YouTube channel found on the authorized Google account.");

  let analyticsSummary: {
    estimatedMinutesWatched?: number;
    views?: number;
    averageViewDuration?: number;
    subscribersGained?: number;
    impressions?: null;
    ctr?: null;
    topVideos?: Array<{ videoId: string; views: number; estimatedMinutesWatched: number; likes: number }>;
    unavailableReason?: string;
    impressionsNote?: string;
  } = {
    impressions: null,
    ctr: null,
    impressionsNote:
      "YouTube Analytics API v2 standard reports do not expose thumbnail impressions/CTR for this query; view them in YouTube Studio.",
  };

  try {
    const ytAnalytics = google.youtubeAnalytics({ version: "v2", auth: client });
    const end = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 28 * 86400_000).toISOString().slice(0, 10);
    const report = await ytAnalytics.reports.query({
      ids: "channel==MINE",
      startDate: start,
      endDate: end,
      metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained",
    });
    const row = report.data.rows?.[0];
    let topVideos: Array<{ videoId: string; views: number; estimatedMinutesWatched: number; likes: number }> = [];
    try {
      const topRes = await ytAnalytics.reports.query({
        ids: "channel==MINE",
        startDate: start,
        endDate: end,
        metrics: "views,estimatedMinutesWatched,likes",
        dimensions: "video",
        sort: "-views",
        maxResults: 10,
      });
      topVideos = (topRes.data.rows || []).map((r) => ({
        videoId: String(r[0] || ""),
        views: Number(r[1] ?? 0),
        estimatedMinutesWatched: Number(r[2] ?? 0),
        likes: Number(r[3] ?? 0),
      }));
    } catch {
      topVideos = [];
    }
    if (row) {
      analyticsSummary = {
        views: Number(row[0] ?? 0),
        estimatedMinutesWatched: Number(row[1] ?? 0),
        averageViewDuration: Number(row[2] ?? 0),
        subscribersGained: Number(row[3] ?? 0),
        impressions: null,
        ctr: null,
        topVideos,
        impressionsNote:
          "Impressions and CTR are not returned by this Analytics API v2 query and are kept null rather than fabricated.",
      };
    }
  } catch (err) {
    analyticsSummary = {
      impressions: null,
      ctr: null,
      unavailableReason:
        err instanceof Error
          ? `Analytics API unavailable: ${err.message}`
          : "YouTube Analytics scope not granted or unavailable.",
    };
  }

  return {
    connected: true,
    channelId: item.id || "",
    title: item.snippet?.title || "",
    customUrl: item.snippet?.customUrl || "",
    description: item.snippet?.description || "",
    thumbnailUrl: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || "",
    subscriberCount: item.statistics?.subscriberCount ? Number(item.statistics.subscriberCount) : null,
    viewCount: item.statistics?.viewCount ? Number(item.statistics.viewCount) : null,
    videoCount: item.statistics?.videoCount ? Number(item.statistics.videoCount) : null,
    grantedScopes: scopes,
    analytics28d: analyticsSummary,
  };
}

export interface LiveChannelVideo {
  videoId: string;
  title: string;
  publishedAt: string;
  thumbnailUrl: string;
  privacyStatus: string;
  url: string;
  viewCount: number | null;
  likeCount: number | null;
  commentCount: number | null;
}

export async function fetchChannelVideos(uid: string, maxResults = 20): Promise<LiveChannelVideo[]> {
  const safeMax = Math.max(1, Math.min(50, maxResults));
  const { client } = await getAuthorizedClient(uid);
  const yt = google.youtube({ version: "v3", auth: client });

  const chRes = await yt.channels.list({ part: ["contentDetails"], mine: true });
  const uploadsPlaylistId = chRes.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsPlaylistId) {
    return [];
  }

  const plRes = await yt.playlistItems.list({
    part: ["contentDetails"],
    playlistId: uploadsPlaylistId,
    maxResults: safeMax,
  });
  const videoIds = (plRes.data.items || [])
    .map((item) => item.contentDetails?.videoId || "")
    .filter(Boolean);
  if (videoIds.length === 0) return [];

  const vidsRes = await yt.videos.list({
    part: ["snippet", "statistics", "status"],
    id: videoIds,
  });
  return (vidsRes.data.items || []).map((v) => ({
    videoId: v.id || "",
    title: v.snippet?.title || "",
    publishedAt: (v.snippet?.publishedAt || "").slice(0, 10),
    thumbnailUrl: v.snippet?.thumbnails?.medium?.url || v.snippet?.thumbnails?.default?.url || "",
    privacyStatus: v.status?.privacyStatus || "unknown",
    url: v.id ? `https://youtu.be/${v.id}` : "",
    viewCount: v.statistics?.viewCount !== undefined ? Number(v.statistics.viewCount) : null,
    likeCount: v.statistics?.likeCount !== undefined ? Number(v.statistics.likeCount) : null,
    commentCount: v.statistics?.commentCount !== undefined ? Number(v.statistics.commentCount) : null,
  }));
}

export interface LiveChannelComment {
  commentId: string;
  videoId: string;
  authorName: string;
  text: string;
  publishedAt: string;
  likeCount: number;
  replyCount: number;
}

export async function fetchChannelComments(uid: string, maxResults = 20): Promise<LiveChannelComment[]> {
  const safeMax = Math.max(1, Math.min(50, maxResults));
  const { client } = await getAuthorizedClient(uid);
  const yt = google.youtube({ version: "v3", auth: client });

  const chRes = await yt.channels.list({ part: ["id"], mine: true });
  const channelId = chRes.data.items?.[0]?.id;
  if (!channelId) throw new Error("No YouTube channel found on the authorized Google account.");

  const res = await yt.commentThreads.list({
    part: ["snippet"],
    allThreadsRelatedToChannelId: channelId,
    maxResults: safeMax,
    order: "time",
  });

  return (res.data.items || []).map((thread) => {
    const top = thread.snippet?.topLevelComment;
    const sn = top?.snippet;
    return {
      commentId: top?.id || thread.id || "",
      videoId: thread.snippet?.videoId || "",
      authorName: sn?.authorDisplayName || "Viewer",
      text: sn?.textDisplay || sn?.textOriginal || "",
      publishedAt: (sn?.publishedAt || "").slice(0, 10),
      likeCount: Number(sn?.likeCount ?? 0),
      replyCount: Number(thread.snippet?.totalReplyCount ?? 0),
    };
  });
}

export async function postYouTubeCommentReply(
  uid: string,
  parentId: string,
  replyText: string
): Promise<{ replyId: string }> {
  const { client } = await getAuthorizedClient(uid);
  const yt = google.youtube({ version: "v3", auth: client });
  const res = await yt.comments.insert({
    part: ["snippet"],
    requestBody: {
      snippet: {
        parentId,
        textOriginal: replyText,
      },
    },
  });
  const replyId = res.data.id || "";
  if (!replyId) {
    throw new Error("YouTube API did not return a reply comment ID.");
  }
  await writeAuditLog(uid, "Comments API", "Posted owner-approved YouTube reply", `Parent: ${parentId}, Reply: ${replyId}`);
  return { replyId };
}

export interface YouTubeUploadParams {
  uid: string;
  videoId: string;
  title?: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  privacyStatus?: "private" | "unlisted" | "public";
  publishAtIso?: string;
  ownerApproved: boolean;
}

export interface YouTubeUploadResult {
  youtubeVideoId: string;
  url: string;
  privacyStatus: string;
  publishAt?: string;
  thumbnailAttached: boolean;
}

/**
 * Real YouTube Data API v3 upload with:
 *  - Atomic Firestore duplicate-upload & lock protection (`runTransaction`)
 *  - Operating mode & emergency stop enforcement
 *  - Verified Cloud Storage MP4 artifact download & cleanup
 *  - Scheduled publishing (`publishAt` ISO-8601 UTC with `privacyStatus: "private"`)
 *  - Optional custom PNG thumbnail upload via `youtube.thumbnails.set`
 */
export async function uploadVideoToYouTube(params: YouTubeUploadParams): Promise<YouTubeUploadResult> {
  const settingsSnap = await db.collection("users").doc(params.uid).collection("settings").doc("agent").get();
  const settings = (settingsSnap.data() || {}) as Record<string, unknown>;
  if (settings.emergencyStopped) {
    throw new NonRetryableJobError("EMERGENCY_STOP_ACTIVE", "Emergency Stop is active. Upload aborted.");
  }
  if (settings.paused) {
    throw new NonRetryableJobError("AGENT_PAUSED", "Agent is paused. Upload aborted.");
  }

  const rawMode = String(settings.approvalMode || "Approval Mode").trim().toLowerCase();
  const isAutopilot = rawMode === "full autopilot mode" || rawMode === "autopilot";
  if (!params.ownerApproved && !isAutopilot) {
    throw new NonRetryableJobError(
      "APPROVAL_REQUIRED",
      `Operating mode (${String(settings.approvalMode || "Approval Mode")}) requires explicit owner approval before YouTube upload.`
    );
  }

  const videoRef = db.collection("users").doc(params.uid).collection("videos").doc(params.videoId);
  const artifactRef = db.collection("server_render_artifacts").doc(params.videoId);

  // Atomic check & lock to prevent duplicate simultaneous uploads
  const txData = await db.runTransaction(async (tx) => {
    const vSnap = await tx.get(videoRef);
    if (!vSnap.exists) {
      throw new NonRetryableJobError("VIDEO_NOT_FOUND", `Video ${params.videoId} not found in Firestore.`);
    }
    const vData = vSnap.data()!;
    if (vData.youtubeVideoId) {
      throw new NonRetryableJobError(
        "DUPLICATE_BLOCKED",
        `Video already uploaded as https://youtu.be/${String(vData.youtubeVideoId)}`
      );
    }
    if (vData.status === "UPLOADING") {
      throw new NonRetryableJobError("UPLOAD_IN_PROGRESS", "This video is already being uploaded.");
    }

    const aSnap = await tx.get(artifactRef);
    if (!aSnap.exists || !aSnap.data()?.storagePath) {
      throw new NonRetryableJobError(
        "ARTIFACT_MISSING",
        "No verified rendered MP4 artifact found in Cloud Storage. Render the video first."
      );
    }
    tx.update(videoRef, { status: "UPLOADING", updatedAt: serverTimestamp() });
    return { video: vData, artifact: aSnap.data()! };
  });

  const bucketName = String(txData.artifact.bucketName || process.env.FIREBASE_STORAGE_BUCKET || "").trim();
  const storagePath = String(txData.artifact.storagePath || "");
  if (!bucketName || !storagePath) {
    await videoRef.update({ status: "FAILED", updatedAt: serverTimestamp() });
    throw new NonRetryableJobError("PROVIDER_NOT_CONFIGURED", "FIREBASE_STORAGE_BUCKET or storagePath is missing.");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sakib-upload-"));
  const localMp4 = path.join(tempDir, "upload.mp4");
  const localThumb = path.join(tempDir, "thumbnail.png");

  try {
    await storage().bucket(bucketName).file(storagePath).download({ destination: localMp4 });
    const mp4Size = fs.statSync(localMp4).size;
    if (mp4Size < 10_000) {
      throw new Error(`Downloaded MP4 artifact is corrupted or empty (${mp4Size} bytes).`);
    }

    const { client } = await getAuthorizedClient(params.uid);
    const yt = google.youtube({ version: "v3", auth: client });

    const effectiveTitle = String(params.title || txData.video.seoTitle || txData.video.title || "SAKIB AI Video").slice(0, 100);
    const effectiveDescription = String(
      params.description || txData.video.seoDescription || `${effectiveTitle}\n\nCreated with SAKIB AI.`
    ).slice(0, 4900);
    const effectiveTags = (params.tags || (Array.isArray(txData.video.tags) ? txData.video.tags : [])).slice(0, 25).map(String);

    let publishAt: string | undefined;
    let privacyStatus: "private" | "unlisted" | "public" = params.privacyStatus || "private";
    if (params.publishAtIso) {
      const targetMs = Date.parse(params.publishAtIso);
      if (Number.isFinite(targetMs) && targetMs > Date.now() + 2 * 60_000) {
        publishAt = new Date(targetMs).toISOString();
        privacyStatus = "private"; // YouTube requires privacyStatus="private" when scheduling publishAt
      }
    }

    const insertRes = await yt.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: {
          title: effectiveTitle,
          description: effectiveDescription,
          tags: effectiveTags,
          categoryId: params.categoryId || "28",
          defaultLanguage: String(txData.video.language || "bn").toLowerCase().startsWith("en") ? "en" : "bn",
        },
        status: {
          privacyStatus,
          ...(publishAt ? { publishAt } : {}),
          selfDeclaredMadeForKids: false,
        },
      },
      media: {
        mimeType: "video/mp4",
        body: fs.createReadStream(localMp4),
      },
    });

    const youtubeVideoId = insertRes.data.id || "";
    if (!youtubeVideoId) {
      throw new Error("YouTube API did not return a video ID after upload.");
    }

    let thumbnailAttached = false;
    const thumbPath = String(txData.artifact.thumbnailStoragePath || "");
    if (thumbPath) {
      try {
        await storage().bucket(bucketName).file(thumbPath).download({ destination: localThumb });
        await yt.thumbnails.set({
          videoId: youtubeVideoId,
          media: {
            mimeType: "image/png",
            body: fs.createReadStream(localThumb),
          },
        });
        thumbnailAttached = true;
      } catch (thumbErr) {
        await writeAuditLog(
          params.uid,
          "YouTube Upload",
          "Video uploaded; custom thumbnail skipped",
          thumbErr instanceof Error ? thumbErr.message : "Thumbnail permission/verification required",
          "WARN"
        );
      }
    }

    const finalStatus = publishAt ? "SCHEDULED" : "PUBLISHED";
    await videoRef.update({
      status: finalStatus,
      youtubeVideoId,
      privacyStatus,
      ...(publishAt ? { scheduledFor: publishAt } : {}),
      updatedAt: serverTimestamp(),
    });
    await artifactRef.set(
      { youtubeVideoId, uploadedAt: serverTimestamp(), status: finalStatus, thumbnailAttached },
      { merge: true }
    );
    await writeAuditLog(
      params.uid,
      "YouTube Upload",
      publishAt ? "Scheduled video on YouTube" : "Published video to YouTube",
      `https://youtu.be/${youtubeVideoId} (${privacyStatus}${publishAt ? `, publishAt=${publishAt}` : ""})`
    );

    return {
      youtubeVideoId,
      url: `https://youtu.be/${youtubeVideoId}`,
      privacyStatus,
      publishAt,
      thumbnailAttached,
    };
  } catch (err) {
    await videoRef.update({ status: "FAILED", updatedAt: serverTimestamp() }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("invalid_grant")) {
      throw new NonRetryableJobError("REAUTH_REQUIRED", "Google OAuth refresh token expired or was revoked. Reconnect YouTube.");
    }
    throw err;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function disconnectAndRevoke(uid: string): Promise<void> {
  try {
    const snap = await db.collection(TOKENS_COLLECTION).doc(uid).get();
    if (snap.exists) {
      const data = snap.data()!;
      const token = data.encryptedAccessToken ? decryptSecret(data.encryptedAccessToken) : null;
      if (token) {
        const client = createOAuthClient();
        await client.revokeToken(token).catch(() => undefined);
      }
    }
  } finally {
    await db.collection(TOKENS_COLLECTION).doc(uid).delete();
    await writeAuditLog(uid, "YouTube OAuth", "Disconnected & revoked tokens", "Encrypted backend tokens deleted", "WARN");
  }
}
