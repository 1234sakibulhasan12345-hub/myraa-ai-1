import fs from "fs";
import path from "path";
import {
  assertInsideDirectory,
  downloadToFileConfined,
  FetchLike,
  ProviderNotConfiguredError,
  validateHttpsPublicUrl,
} from "./errors";

export interface VideoClipRequest {
  prompt: string;
  aspectRatio: "9:16" | "16:9";
  durationSec: number;
  workDir: string;
  outputPath: string;
  sceneIndex: number;
  signal?: AbortSignal;
}

export interface VideoClipResult {
  outputPath: string;
  bytes: number;
  durationSec: number;
  providerName: string;
  externalJobId?: string;
}

export interface VideoGenerationProvider {
  readonly name: string;
  isConfigured(): boolean;
  missingEnvVars(): string[];
  generateClip(req: VideoClipRequest): Promise<VideoClipResult>;
}

export interface HttpVideoProviderOptions {
  apiKey?: string;
  endpoint?: string;
  model?: string;
  mode?: "async_poll" | "sync_binary";
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  fetchImpl?: FetchLike;
}

/**
 * Production REST video-generation provider adapter.
 * Supports:
 *  - `async_poll` (default): POST submits job -> receives `{ id, statusUrl }` or `{ status, videoUrl }`
 *    and polls until completed, then downloads the HTTPS MP4 clip with SSRF & size checks.
 *  - `sync_binary`: POST returns `video/mp4` bytes directly (or JSON `{ videoUrl }`).
 *
 * Compatible with authorized text-to-video / image-to-video gateways (e.g., Runway proxy,
 * Veo gateway, Luma/Kling proxy). Never fabricates or substitutes fake video clips.
 */
export class HttpVideoGenerationProvider implements VideoGenerationProvider {
  public readonly name: string;
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly mode: "async_poll" | "sync_binary";
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpVideoProviderOptions = {}) {
    this.apiKey = (opts.apiKey ?? process.env.VIDEO_PROVIDER_API_KEY ?? "").trim();
    this.endpoint = (opts.endpoint ?? process.env.VIDEO_PROVIDER_ENDPOINT ?? "").trim();
    this.model = (opts.model ?? process.env.VIDEO_PROVIDER_MODEL ?? "default").trim();
    const envMode = (opts.mode ?? process.env.VIDEO_PROVIDER_MODE ?? "async_poll").trim().toLowerCase();
    this.mode = envMode === "sync_binary" ? "sync_binary" : "async_poll";
    this.pollIntervalMs = opts.pollIntervalMs ?? 5_000;
    this.maxPollAttempts = opts.maxPollAttempts ?? 36;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.name = `http-video:${this.model}`;
  }

  public missingEnvVars(): string[] {
    const missing: string[] = [];
    if (!this.apiKey) missing.push("VIDEO_PROVIDER_API_KEY");
    if (!this.endpoint) missing.push("VIDEO_PROVIDER_ENDPOINT");
    return missing;
  }

  public isConfigured(): boolean {
    return this.missingEnvVars().length === 0;
  }

  public async generateClip(req: VideoClipRequest): Promise<VideoClipResult> {
    const missing = this.missingEnvVars();
    if (missing.length > 0) {
      throw new ProviderNotConfiguredError(
        "video",
        missing,
        "Configure an authorized text-to-video provider gateway URL and API key on Render."
      );
    }

    const submitUrl = validateHttpsPublicUrl(this.endpoint, "VIDEO_PROVIDER_ENDPOINT");
    const safeOut = assertInsideDirectory(req.workDir, req.outputPath);

    const submitRes = await this.fetchImpl(submitUrl.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, video/mp4",
      },
      body: JSON.stringify({
        model: this.model,
        prompt: req.prompt,
        aspect_ratio: req.aspectRatio,
        duration_seconds: Math.max(2, Math.min(30, Math.round(req.durationSec))),
        scene_index: req.sceneIndex,
      }),
      signal: req.signal,
    });

    if (!submitRes.ok) {
      const errBody = await submitRes.text().catch(() => "");
      throw new Error(
        `Video provider HTTP ${submitRes.status} on scene ${req.sceneIndex}: ${errBody.slice(0, 300)}`
      );
    }

    const contentType = (submitRes.headers.get("content-type") || "").toLowerCase();
    if (contentType.startsWith("video/") || (this.mode === "sync_binary" && contentType.startsWith("application/octet-stream"))) {
      const buf = Buffer.from(await submitRes.arrayBuffer());
      if (buf.length < 10_000) {
        throw new Error(`Video provider returned an invalid/too-small clip (${buf.length} bytes).`);
      }
      fs.mkdirSync(path.dirname(safeOut), { recursive: true });
      fs.writeFileSync(safeOut, buf);
      return {
        outputPath: safeOut,
        bytes: buf.length,
        durationSec: req.durationSec,
        providerName: this.name,
      };
    }

    const json = (await submitRes.json()) as Record<string, unknown>;
    const directVideoUrl = extractString(json, ["videoUrl", "video_url", "outputUrl", "output_url", "url"]);
    const externalJobId = extractString(json, ["id", "jobId", "job_id", "taskId", "task_id"]);

    if (directVideoUrl) {
      const dl = await downloadToFileConfined(directVideoUrl, req.workDir, safeOut, {
        fetchImpl: this.fetchImpl,
        minBytes: 10_000,
        allowedContentPrefixes: ["video/"],
      });
      return {
        outputPath: dl.outputPath,
        bytes: dl.bytes,
        durationSec: req.durationSec,
        providerName: this.name,
        externalJobId: externalJobId || undefined,
      };
    }

    const statusUrl =
      extractString(json, ["statusUrl", "status_url", "pollUrl", "poll_url"]) ||
      (externalJobId ? `${submitUrl.toString().replace(/\/$/, "")}/${encodeURIComponent(externalJobId)}` : "");

    if (!statusUrl) {
      throw new Error("Video provider response missing both videoUrl and polling statusUrl/id.");
    }

    validateHttpsPublicUrl(statusUrl, "video status URL");

    for (let attempt = 1; attempt <= this.maxPollAttempts; attempt++) {
      if (req.signal?.aborted) {
        throw new Error("Video generation cancelled by signal/emergency stop.");
      }
      await sleep(this.pollIntervalMs, req.signal);

      const pollRes = await this.fetchImpl(statusUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
        signal: req.signal,
      });
      if (!pollRes.ok) {
        throw new Error(`Video provider polling HTTP ${pollRes.status} for job ${externalJobId || "unknown"}`);
      }
      const pollJson = (await pollRes.json()) as Record<string, unknown>;
      const status = extractString(pollJson, ["status", "state"]).toLowerCase();

      if (status === "failed" || status === "error" || status === "cancelled") {
        const reason = extractString(pollJson, ["error", "message", "failureReason"]) || "unknown provider failure";
        throw new Error(`Video provider job ${externalJobId || ""} ${status}: ${reason}`);
      }

      const readyUrl = extractString(pollJson, ["videoUrl", "video_url", "outputUrl", "output_url", "url"]);
      if (readyUrl && (status === "completed" || status === "succeeded" || status === "done" || status === "ready" || !status)) {
        const dl = await downloadToFileConfined(readyUrl, req.workDir, safeOut, {
          fetchImpl: this.fetchImpl,
          minBytes: 10_000,
          allowedContentPrefixes: ["video/"],
        });
        return {
          outputPath: dl.outputPath,
          bytes: dl.bytes,
          durationSec: req.durationSec,
          providerName: this.name,
          externalJobId: externalJobId || undefined,
        };
      }
    }

    throw new Error(`Video provider job ${externalJobId || ""} timed out after ${this.maxPollAttempts} polls.`);
  }
}

function extractString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new Error("Operation aborted."));
        },
        { once: true }
      );
    }
  });
}

export function createVideoProviderFromEnv(): VideoGenerationProvider {
  return new HttpVideoGenerationProvider();
}
