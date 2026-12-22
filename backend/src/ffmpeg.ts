import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface RenderPlan {
  workDir: string;
  clipPaths: string[];
  narrationPath?: string;
  musicPath?: string;
  subtitlePath?: string;
  outputPath: string;
  isShort: boolean;
}

function assertInsideDir(baseDir: string, target: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(target);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path confinement violation: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

/**
 * Safely assembles scenes, optional narration/music audio ducking, and subtitles via FFmpeg.
 * Uses execFile (no shell interpolation) and strict path confinement.
 */
export async function renderVideoWithFfmpeg(plan: RenderPlan): Promise<{ outputPath: string; bytes: number }> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const baseDir = path.resolve(plan.workDir);
  const outPath = assertInsideDir(baseDir, plan.outputPath);

  if (plan.clipPaths.length === 0) {
    throw new Error("No scene clips supplied. Connect an authorized video-generation provider first.");
  }

  const verifiedClips = plan.clipPaths.map((p) => {
    const safe = assertInsideDir(baseDir, p);
    if (!fs.existsSync(safe)) throw new Error(`Missing scene file: ${path.basename(safe)}`);
    return safe;
  });

  const concatListPath = assertInsideDir(baseDir, path.join(baseDir, "concat.txt"));
  const concatBody = verifiedClips.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join("\n");
  fs.writeFileSync(concatListPath, concatBody, "utf8");

  const width = plan.isShort ? 1080 : 1920;
  const height = plan.isShort ? 1920 : 1080;

  const args: string[] = [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", concatListPath,
  ];

  if (plan.narrationPath) {
    args.push("-i", assertInsideDir(baseDir, plan.narrationPath));
  }
  if (plan.musicPath) {
    args.push("-i", assertInsideDir(baseDir, plan.musicPath));
  }

  const vfFilters = [`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`];
  if (plan.subtitlePath) {
    const safeSub = assertInsideDir(baseDir, plan.subtitlePath)
      .replace(/\\/g, "\\\\")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");
    vfFilters.push(`subtitles='${safeSub}'`);
  }

  args.push("-vf", vfFilters.join(","));
  args.push("-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p");

  if (plan.narrationPath && plan.musicPath) {
    args.push(
      "-filter_complex",
      "[1:a]volume=1.0[narr];[2:a]volume=0.18[bgm];[narr][bgm]amix=inputs=2:duration=first[aout]",
      "-map", "0:v", "-map", "[aout]", "-c:a", "aac", "-b:a", "192k"
    );
  } else if (plan.narrationPath) {
    args.push("-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "192k", "-shortest");
  } else if (plan.musicPath) {
    args.push("-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "128k", "-shortest");
  } else {
    args.push("-c:a", "aac", "-b:a", "128k");
  }

  args.push("-movflags", "+faststart", outPath);

  await execFileAsync(ffmpegBin, args, { timeout: 5 * 60 * 1000 });
  const stat = fs.statSync(outPath);
  if (stat.size < 10_000) {
    throw new Error("Rendered video file failed integrity check (output too small).");
  }
  return { outputPath: outPath, bytes: stat.size };
}

let cachedFfmpegAvailable: boolean | null = null;

export async function checkFfmpegAvailable(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  try {
    await execFileAsync(ffmpegBin, ["-version"], { timeout: 5_000 });
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export interface MediaProbeInfo {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
}

export async function probeMediaFile(filePath: string): Promise<MediaProbeInfo> {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";
  const { stdout } = await execFileAsync(
    ffprobeBin,
    [
      "-v", "error",
      "-print_format", "json",
      "-show_format",
      "-show_streams",
      path.resolve(filePath),
    ],
    { timeout: 15_000 }
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
    }>;
  };
  const streams = parsed.streams || [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");
  return {
    durationSec: Number(parsed.format?.duration || 0),
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    videoCodec: videoStream?.codec_name || "",
    audioCodec: audioStream?.codec_name || "",
  };
}
