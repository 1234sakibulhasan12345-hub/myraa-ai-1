import { Queue } from "bullmq";
import IORedis from "ioredis";

export type AutomationJobType =
  | "trend_research"
  | "content_plan"
  | "script_generation"
  | "video_render"
  | "thumbnail_sync"
  | "youtube_upload"
  | "analytics_sync";

export interface AutomationJobPayload {
  uid: string;
  jobType: AutomationJobType;
  videoId?: string;
  taskId?: string;
  topic?: string;
  format?: "Short" | "Long-form";
  language?: "Bengali" | "English" | "Mixed BN-EN";
  timezone?: string;
  scheduledIso?: string;
  privacyStatus?: "private" | "unlisted" | "public";
  ownerApproved?: boolean;
  requestedAt: string;
}

/**
 * Generates a deterministic BullMQ jobId for non-repeating video jobs to prevent duplicate queuing.
 */
export function buildDedupeJobId(
  uid: string,
  jobType: AutomationJobType,
  videoId?: string,
  cronPattern?: string
): string | undefined {
  if (cronPattern) return undefined; // Repeatable jobs use BullMQ repeat scheduler key
  if (!videoId) return undefined;
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  const safeVid = videoId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  return `${safeUid}__${jobType}__${safeVid}`;
}

export const AUTOMATION_QUEUE_NAME = "sakib-ai-automation";

export function isRedisConfigured(): boolean {
  return Boolean(process.env.REDIS_URL?.trim());
}

const rawRedisUrl = process.env.REDIS_URL?.trim() || "redis://127.0.0.1:6379";
const usesTls = rawRedisUrl.startsWith("rediss://");

export const redisConnection = new IORedis(rawRedisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: true,
  connectTimeout: 4_000,
  commandTimeout: 4_000,
  ...(usesTls ? { tls: { rejectUnauthorized: true } } : {}),
  retryStrategy(times) {
    // Back off gently when Redis is temporarily unreachable or not yet provisioned
    if (!isRedisConfigured() && times > 1) return null;
    return Math.min(times * 1_000, 15_000);
  },
});

// Prevent unhandled 'error' events from crashing the existing Render HTTP server
redisConnection.on("error", (err) => {
  console.warn("[sakib-redis] connection warning:", err.message);
});

let cachedQueue: Queue<AutomationJobPayload> | null = null;

export function getAutomationQueue(): Queue<AutomationJobPayload> {
  if (!isRedisConfigured()) {
    throw new Error("REDIS_URL is not configured on Render. Add a Render Key Value (Redis) instance and set REDIS_URL.");
  }
  if (!cachedQueue) {
    cachedQueue = new Queue<AutomationJobPayload>(AUTOMATION_QUEUE_NAME, {
      connection: redisConnection as never,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 15_000,
        },
        removeOnComplete: { age: 7 * 86400, count: 200 },
        removeOnFail: { age: 14 * 86400, count: 200 },
      },
    });
  }
  return cachedQueue;
}

/**
 * Non-blocking Redis health check with strict timeout so GET /health never hangs on Render.
 */
export async function checkRedisHealth(): Promise<boolean> {
  if (!isRedisConfigured()) return false;
  try {
    const pingPromise = (async () => {
      if (redisConnection.status === "wait" || redisConnection.status === "end") {
        await redisConnection.connect();
      }
      const res = await redisConnection.ping();
      return res === "PONG";
    })();
    const timeoutPromise = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_500));
    return await Promise.race([pingPromise, timeoutPromise]);
  } catch {
    return false;
  }
}

export async function getQueueHealthCounts(): Promise<{
  waiting: number;
  active: number;
  delayed: number;
  completed: number;
  failed: number;
  paused: boolean;
} | null> {
  if (!isRedisConfigured()) return null;
  try {
    const q = getAutomationQueue();
    const [counts, paused] = await Promise.all([
      q.getJobCounts("waiting", "active", "delayed", "completed", "failed"),
      q.isPaused(),
    ]);
    return {
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      completed: counts.completed ?? 0,
      failed: counts.failed ?? 0,
      paused,
    };
  } catch {
    return null;
  }
}

export async function retryUserJob(uid: string, jobId: string): Promise<boolean> {
  const q = getAutomationQueue();
  const job = await q.getJob(jobId);
  if (!job || job.data.uid !== uid) return false;
  await job.retry();
  return true;
}

export async function removeUserJob(uid: string, jobId: string): Promise<boolean> {
  const q = getAutomationQueue();
  const job = await q.getJob(jobId);
  if (!job || job.data.uid !== uid) return false;
  await job.remove();
  return true;
}
