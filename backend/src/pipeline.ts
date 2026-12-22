import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { db, serverTimestamp, storage, writeAuditLog } from "./firebase";
import { probeMediaFile, renderVideoWithFfmpeg } from "./ffmpeg";
import { assertInsideDirectory, NonRetryableJobError, ProviderNotConfiguredError } from "./providers/errors";
import { createVideoProviderFromEnv, VideoGenerationProvider } from "./providers/videoProvider";
import { createVoiceProviderFromEnv, VoiceGenerationProvider } from "./providers/voiceProvider";
import { buildScenePlan, writeSrtFileConfined } from "./subtitles";

export interface ProductionPipelineInput {
  uid: string;
  videoId: string;
  title?: string;
  format?: "Short" | "Long-form";
  language?: "Bengali" | "English" | "Mixed BN-EN";
  includeVoiceover?: boolean;
  signal?: AbortSignal;
  videoProvider?: VideoGenerationProvider;
  voiceProvider?: VoiceGenerationProvider;
}

export interface ProductionPipelineResult {
  renderId: string;
  videoId: string;
  storagePath: string;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
  sceneCount: number;
  hasAudio: boolean;
  thumbnailStoragePath: string;
}

async function assertNotStopped(uid: string): Promise<Record<string, unknown>> {
  const snap = await db.collection("users").doc(uid).collection("settings").doc("agent").get();
  const data = (snap.data() || {}) as Record<string, unknown>;
  if (data.emergencyStopped) {
    throw new NonRetryableJobError("EMERGENCY_STOP_ACTIVE", "Emergency Stop is active. Production aborted.");
  }
  if (data.paused) {
    throw new NonRetryableJobError("AGENT_PAUSED", "Agent is paused. Production aborted.");
  }
  return data;
}

function resolveOptionalMusicTrack(): string | undefined {
  const musicDir = process.env.MUSIC_LIBRARY_DIR?.trim();
  if (!musicDir || !fs.existsSync(musicDir)) return undefined;
  const files = fs.readdirSync(musicDir).filter((f) => /\.(mp3|wav|m4a|aac)$/i.test(f));
  if (files.length === 0) return undefined;
  const chosen = path.join(path.resolve(musicDir), files[0]);
  return assertInsideDirectory(musicDir, chosen);
}

/**
 * Full server-side production pipeline:
 * 1. Validate operational state, daily limits, and provider/storage configuration.
 * 2. Load Firestore video project + linked script.
 * 3. Build scene plan from script visualPrompts/sceneBreakdown.
 * 4. Generate real video clips via VideoGenerationProvider.
 * 5. Generate real voiceover MP3 via VoiceGenerationProvider (when configured/requested).
 * 6. Generate UTF-8 Bengali/English SRT subtitles.
 * 7. Mix narration + optional licensed BGM + subtitles via FFmpeg (H.264/AAC).
 * 8. Probe final MP4 via ffprobe for stream integrity.
 * 9. Upload final MP4 artifact to Firebase Cloud Storage and persist metadata in Firestore.
 */
export async function runVideoProductionPipeline(
  input: ProductionPipelineInput
): Promise<ProductionPipelineResult> {
  const videoProvider = input.videoProvider ?? createVideoProviderFromEnv();
  const voiceProvider = input.voiceProvider ?? createVoiceProviderFromEnv();
  const bucketName = process.env.FIREBASE_STORAGE_BUCKET?.trim() || "";

  // Fail fast with exact missing environment variables before incurring any API cost
  const missingEnv: string[] = [];
  if (!videoProvider.isConfigured()) {
    missingEnv.push(...videoProvider.missingEnvVars());
  }
  if (input.includeVoiceover !== false && !voiceProvider.isConfigured()) {
    missingEnv.push(...voiceProvider.missingEnvVars());
  }
  if (!bucketName) {
    missingEnv.push("FIREBASE_STORAGE_BUCKET");
  }
  if (missingEnv.length > 0) {
    throw new ProviderNotConfiguredError(
      "production-pipeline",
      Array.from(new Set(missingEnv)),
      "Set these environment variables on Render before executing automated video rendering."
    );
  }

  const settings = await assertNotStopped(input.uid);

  const videoRef = db.collection("users").doc(input.uid).collection("videos").doc(input.videoId);
  const videoSnap = await videoRef.get();
  if (!videoSnap.exists) {
    throw new NonRetryableJobError("VIDEO_NOT_FOUND", `Video project ${input.videoId} does not exist in Firestore.`);
  }
  const video = videoSnap.data()!;

  const title = String(input.title || video.title || "Untitled Video");
  const format = (input.format || video.format || "Short") === "Long-form" ? "Long-form" : "Short";
  const isShort = format === "Short";
  const rawLang = String(input.language || video.language || "Bengali");
  const language: "Bengali" | "English" | "Mixed BN-EN" =
    rawLang === "English" || rawLang === "Mixed BN-EN" ? rawLang : "Bengali";

  // Load linked script if present
  let narrationText = title;
  let subtitleText = "";
  let visualPrompts = "";
  let sceneBreakdown = "";
  let targetDurationSec = isShort ? 30 : 120;

  if (video.scriptId) {
    const scriptSnap = await db.collection("users").doc(input.uid).collection("scripts").doc(String(video.scriptId)).get();
    if (scriptSnap.exists) {
      const s = scriptSnap.data()!;
      narrationText = String(s.narrationScript || title);
      subtitleText = String(s.subtitleText || "");
      visualPrompts = String(s.visualPrompts || "");
      sceneBreakdown = String(s.sceneBreakdown || "");
      targetDurationSec = Math.max(10, Number(s.estimatedDurationSec || targetDurationSec));
    }
  }

  const maxDaily = Number(settings.maxDailyGenerations || process.env.MAX_DAILY_GENERATIONS || 5);
  if (maxDaily <= 0) {
    throw new NonRetryableJobError("DAILY_LIMIT_REACHED", "Daily generation cap is set to 0.");
  }

  const scenes = buildScenePlan({
    title,
    visualPrompts,
    sceneBreakdown,
    isShort,
    targetDurationSec,
  });

  const renderId = crypto.randomUUID();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `sakib-render-${renderId.slice(0, 8)}-`));

  try {
    const clipPaths: string[] = [];
    for (const scene of scenes) {
      await assertNotStopped(input.uid);
      if (input.signal?.aborted) throw new Error("Render cancelled.");
      const clipOut = path.join(workDir, `scene_${scene.index}.mp4`);
      const clipRes = await videoProvider.generateClip({
        prompt: scene.prompt,
        aspectRatio: isShort ? "9:16" : "16:9",
        durationSec: scene.durationSec,
        workDir,
        outputPath: clipOut,
        sceneIndex: scene.index,
        signal: input.signal,
      });
      clipPaths.push(clipRes.outputPath);
    }

    let narrationPath: string | undefined;
    if (input.includeVoiceover !== false && voiceProvider.isConfigured()) {
      await assertNotStopped(input.uid);
      const voiceOut = path.join(workDir, "narration.mp3");
      const voiceRes = await voiceProvider.synthesizeSpeech({
        text: narrationText,
        language,
        voiceStyle: String(video.voiceStyle || settings.aiVoice || ""),
        workDir,
        outputPath: voiceOut,
        signal: input.signal,
      });
      narrationPath = voiceRes.outputPath;
    }

    const totalPlannedSec = scenes.reduce((sum, s) => sum + s.durationSec, 0);
    const subtitlePath = writeSrtFileConfined(
      workDir,
      path.join(workDir, "captions.srt"),
      subtitleText || narrationText,
      totalPlannedSec
    );

    const externalMusic = resolveOptionalMusicTrack();
    let localMusicPath: string | undefined;
    if (externalMusic) {
      const dest = path.join(workDir, `bgm${path.extname(externalMusic)}`);
      fs.copyFileSync(externalMusic, dest);
      localMusicPath = dest;
    }

    await assertNotStopped(input.uid);

    const finalMp4 = path.join(workDir, `${renderId}.mp4`);
    const renderRes = await renderVideoWithFfmpeg({
      workDir,
      clipPaths,
      narrationPath,
      musicPath: localMusicPath,
      subtitlePath,
      outputPath: finalMp4,
      isShort,
    });

    const probe = await probeMediaFile(renderRes.outputPath);
    if (!probe.hasVideo || probe.durationSec < 1) {
      throw new Error("Rendered MP4 failed ffprobe video stream validation.");
    }

    // Upload verified final MP4 artifact to Firebase Cloud Storage
    const storagePath = `users/${input.uid}/renders/${input.videoId}/${renderId}.mp4`;
    await storage().bucket(bucketName).upload(renderRes.outputPath, {
      destination: storagePath,
      metadata: {
        contentType: "video/mp4",
        metadata: {
          uid: input.uid,
          videoId: input.videoId,
          renderId,
          format,
          language,
          durationSec: String(Math.round(probe.durationSec)),
        },
      },
    });

    // Find latest linked thumbnail stored in Cloud Storage (if any)
    let thumbnailStoragePath = "";
    const thumbSnap = await db
      .collection("users")
      .doc(input.uid)
      .collection("thumbnails")
      .where("videoId", "==", input.videoId)
      .limit(5)
      .get();
    for (const doc of thumbSnap.docs) {
      const notes = String(doc.data().notes || "");
      const m = notes.match(/gs:\/\/[^/]+\/(users\/[^\s]+\.png)/);
      if (m?.[1]) {
        thumbnailStoragePath = m[1];
        break;
      }
    }

    // Store backend render metadata under a dedicated backend-only subcollection (preserves strict client firestore.rules)
    await db.collection("server_render_artifacts").doc(input.videoId).set({
      uid: input.uid,
      videoId: input.videoId,
      renderId,
      storagePath,
      bucketName,
      bytes: renderRes.bytes,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      videoCodec: probe.videoCodec,
      audioCodec: probe.audioCodec,
      hasAudio: probe.hasAudio,
      sceneCount: scenes.length,
      thumbnailStoragePath,
      status: "RENDERED",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    // Update user-visible video project fields strictly allowed by firestore.rules
    await videoRef.update({
      sceneCount: scenes.length,
      status: "WAITING_APPROVAL",
      qcSummary: `Rendered MP4 verified (${Math.round(probe.durationSec)}s, ${probe.width}x${probe.height}, ${(renderRes.bytes / (1024 * 1024)).toFixed(2)} MB). Ready for owner approval & upload.`,
      updatedAt: serverTimestamp(),
    });

    await writeAuditLog(
      input.uid,
      "Production Pipeline",
      "Completed FFmpeg MP4 render",
      `${title} • ${probe.width}x${probe.height} • ${Math.round(probe.durationSec)}s • ${storagePath}`
    );

    return {
      renderId,
      videoId: input.videoId,
      storagePath,
      bytes: renderRes.bytes,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      sceneCount: scenes.length,
      hasAudio: probe.hasAudio,
      thumbnailStoragePath,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
