import "dotenv/config";
import { UnrecoverableError, Worker } from "bullmq";
import { google } from "googleapis";
import { db, serverTimestamp, writeAuditLog } from "./firebase";
import { fetchLiveChannelAndAnalytics, getAuthorizedClient, uploadVideoToYouTube } from "./oauth";
import { runVideoProductionPipeline } from "./pipeline";
import { NonRetryableJobError, ProviderNotConfiguredError } from "./providers/errors";
import { AUTOMATION_QUEUE_NAME, AutomationJobPayload, isRedisConfigured, redisConnection } from "./queue";

if (!isRedisConfigured()) {
  console.error(
    "[sakib-worker] REDIS_URL is missing. Configure Render Key Value (Redis) and set REDIS_URL before starting worker."
  );
  process.exit(1);
}

async function syncTaskStatus(
  uid: string,
  taskId: string | undefined,
  status: "RUNNING" | "COMPLETED" | "FAILED" | "WAITING_APPROVAL" | "CANCELLED",
  outputRef = "",
  errorMessage = ""
): Promise<void> {
  if (!taskId) return;
  try {
    await db
      .collection("users")
      .doc(uid)
      .collection("tasks")
      .doc(taskId)
      .update({
        status,
        outputRef: outputRef.slice(0, 480),
        errorMessage: errorMessage.slice(0, 1900),
        updatedAt: serverTimestamp(),
      });
  } catch {
    // Task doc may have been deleted by user; ignore silently
  }
}

async function assertOperational(uid: string): Promise<boolean> {
  const snap = await db.collection("users").doc(uid).collection("settings").doc("agent").get();
  const data = snap.data();
  if (data?.emergencyStopped || data?.paused) {
    await writeAuditLog(uid, "Worker", "Skipped job — agent paused or emergency stopped", "", "WARN");
    return false;
  }
  return true;
}

const worker = new Worker<AutomationJobPayload>(
  AUTOMATION_QUEUE_NAME,
  async (job) => {
    const { uid, jobType, topic, timezone, videoId, taskId, format, language, privacyStatus, scheduledIso, ownerApproved } =
      job.data;
    const canRun = await assertOperational(uid);
    if (!canRun) {
      await syncTaskStatus(uid, taskId, "CANCELLED", `bullmq:${job.id}`, "Skipped because agent is paused or emergency stopped.");
      return { skipped: true, reason: "Agent paused or emergency stopped" };
    }

    await syncTaskStatus(uid, taskId, "RUNNING", `bullmq:${job.id}`);
    await writeAuditLog(
      uid,
      "Worker",
      `Started ${jobType}`,
      `BullMQ Job #${job.id} • Attempt ${job.attemptsMade + 1} • TZ: ${timezone || "Asia/Dhaka"}`
    );

    try {
      switch (jobType) {
        case "analytics_sync": {
          const result = await fetchLiveChannelAndAnalytics(uid);
          const views = result.analytics28d.views ?? "N/A";
          await writeAuditLog(
            uid,
            "Analytics Worker",
            "Synced live YouTube channel & 28d analytics",
            `${result.title} • Subs: ${result.subscriberCount ?? "hidden"} • 28d views: ${views}`
          );
          await syncTaskStatus(uid, taskId, "COMPLETED", `yt-analytics:${result.channelId}`);
          return { channelId: result.channelId, analytics28d: result.analytics28d };
        }

        case "trend_research": {
          const { client } = await getAuthorizedClient(uid);
          const yt = google.youtube({ version: "v3", auth: client });
          const region = "BD";
          const popular = await yt.videos.list({
            part: ["snippet", "statistics"],
            chart: "mostPopular",
            regionCode: region,
            maxResults: 8,
          });
          const items = popular.data.items || [];
          for (const item of items) {
            const views = Number(item.statistics?.viewCount || 0);
            await db.collection("users").doc(uid).collection("trends").add({
              userId: uid,
              topicTitle: (item.snippet?.title || "Trending Video").slice(0, 220),
              category: "Mixed Trends",
              source: `YouTube Data API v3 (${region})`,
              publishedDate: (item.snippet?.publishedAt || "").slice(0, 10),
              trendEvidence: `Measured views: ${views} • Channel: ${item.snippet?.channelTitle || ""}`,
              searchDemand: views >= 100_000 ? "High (Measured)" : "Rising (Measured)",
              competitionEstimate: "Evaluate in Studio",
              growthSignal: `Worker Trend Sync (${region})`,
              suggestedFormat: "Short",
              suggestedLanguage: "Bengali",
              opportunityScore: Math.max(50, Math.min(95, Math.floor(views / 10_000))),
              measuredData: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
          await writeAuditLog(uid, "Worker", "Completed trend_research", `Synced ${items.length} measured trends from YouTube`);
          await syncTaskStatus(uid, taskId, "COMPLETED", `trends:${items.length}`);
          return { syncedCount: items.length };
        }

        case "video_render": {
          if (!videoId) {
            throw new NonRetryableJobError("INVALID_PAYLOAD", "videoId is required for video_render jobs.");
          }
          const result = await runVideoProductionPipeline({
            uid,
            videoId,
            title: topic,
            format,
            language,
          });
          await syncTaskStatus(uid, taskId, "WAITING_APPROVAL", `render:${result.storagePath}`);
          return result;
        }

        case "youtube_upload": {
          if (!videoId) {
            throw new NonRetryableJobError("INVALID_PAYLOAD", "videoId is required for youtube_upload jobs.");
          }
          const upload = await uploadVideoToYouTube({
            uid,
            videoId,
            title: topic,
            privacyStatus,
            publishAtIso: scheduledIso,
            ownerApproved: Boolean(ownerApproved),
          });
          await syncTaskStatus(uid, taskId, "COMPLETED", upload.url);
          return upload;
        }

        default: {
          await writeAuditLog(
            uid,
            "Worker",
            `Logged ${jobType}`,
            `Job acknowledged (${topic || "n/a"}). Dedicated AI generation runs in Android/Firebase AI Logic or future worker adapter.`
          );
          await syncTaskStatus(uid, taskId, "COMPLETED", `ack:${jobType}`);
          return { status: "acknowledged", jobType };
        }
      }
    } catch (err) {
      if (err instanceof ProviderNotConfiguredError || err instanceof NonRetryableJobError) {
        await syncTaskStatus(uid, taskId, "FAILED", `bullmq:${job.id}`, err.message);
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
  },
  {
    connection: redisConnection as never,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 2),
  }
);

worker.on("failed", async (job, err) => {
  if (job?.data?.uid) {
    await syncTaskStatus(job.data.uid, job.data.taskId, "FAILED", `bullmq:${job.id}`, err.message);
    await writeAuditLog(job.data.uid, "Worker", `Failed ${job.data.jobType}`, err.message, "ERROR");
  }
  console.error(`[sakib-worker] Job ${job?.id} failed:`, err.message);
});

worker.on("ready", () => {
  console.log("[sakib-worker] SAKIB AI BullMQ worker is ready and listening on Redis.");
});

async function shutdown(signal: string) {
  console.log(`[sakib-worker] Received ${signal}; closing BullMQ worker gracefully...`);
  await worker.close();
  await redisConnection.quit().catch(() => undefined);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
