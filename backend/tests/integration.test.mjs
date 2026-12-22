import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

// Ensure clean test env (no live external credentials leaked into unit/simulated tests)
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
delete process.env.REDIS_URL;
delete process.env.VIDEO_PROVIDER_API_KEY;
delete process.env.VIDEO_PROVIDER_ENDPOINT;
delete process.env.VOICE_PROVIDER_API_KEY;
delete process.env.ELEVENLABS_API_KEY;
delete process.env.ELEVENLABS_VOICE_ID;
delete process.env.VOICE_PROVIDER_ENDPOINT;
delete process.env.FIREBASE_STORAGE_BUCKET;
delete process.env.GOOGLE_OAUTH_CLIENT_ID;
delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
delete process.env.GOOGLE_OAUTH_REDIRECT_URI;

const { encryptSecret, decryptSecret, signOAuthState, verifyOAuthState, escapeHtml } = require("../dist/crypto");
const { validateHttpsPublicUrl, ProviderNotConfiguredError } = require("../dist/providers/errors");
const { HttpVideoGenerationProvider } = require("../dist/providers/videoProvider");
const { ConfigurableVoiceProvider } = require("../dist/providers/voiceProvider");
const { buildSrtContent, buildScenePlan, writeSrtFileConfined } = require("../dist/subtitles");
const { buildDedupeJobId } = require("../dist/queue");
const { checkFfmpegAvailable, renderVideoWithFfmpeg, probeMediaFile } = require("../dist/ffmpeg");
const { getSakibHealthMetadata, sakibPublicOAuthCallbackRouter, sakibProtectedRouter } = require("../dist/sakibRouter");
const express = require("express");

test("[UNIT] crypto AES-256-GCM round-trip, tamper rejection, HMAC OAuth state, escapeHtml", () => {
  const token = "ya29.test-oauth-refresh-token-value";
  const encrypted = encryptSecret(token);
  assert.notEqual(encrypted, token);
  assert.equal(decryptSecret(encrypted), token);
  assert.throws(() => decryptSecret(encrypted.slice(0, -2) + "ff"));

  const state = signOAuthState(JSON.stringify({ uid: "owner_1", ts: Date.now() }));
  assert.ok(verifyOAuthState(state));
  assert.equal(verifyOAuthState(state + "x"), null);
  assert.equal(escapeHtml("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
});

test("[UNIT] subtitles SRT generation handles Bengali + English UTF-8 and scene plans", () => {
  const srt = buildSrtContent(
    "আজকের ভিডিওতে আমরা AI টুলস নিয়ে জানব। Let's explore how automation works in 2027!",
    12
  );
  assert.match(srt, /00:00:00,000 --> /);
  assert.match(srt, /আজকের ভিডিওতে আমরা AI টুলস নিয়ে জানব/);
  assert.match(srt, /Let's explore how automation works in 2027/);

  const scenes = buildScenePlan({
    title: "AI Automation Guide",
    visualPrompts: "1. Glowing Dhaka skyline at night\n2. Developer reviewing YouTube analytics dashboard",
    isShort: true,
    targetDurationSec: 20,
  });
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0].prompt, "Glowing Dhaka skyline at night");
});

test("[UNIT] SSRF guard blocks HTTP, localhost, cloud metadata, and private IP ranges", () => {
  assert.doesNotThrow(() => validateHttpsPublicUrl("https://api.elevenlabs.io/v1/text-to-speech/abc"));
  for (const bad of [
    "http://api.example.com/video",
    "https://localhost/internal",
    "https://127.0.0.1/secret",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/api",
    "https://192.168.1.10/admin",
    "https://172.16.0.1/internal",
    "https://[::1]/loopback",
  ]) {
    assert.throws(() => validateHttpsPublicUrl(bad), `Expected SSRF block for ${bad}`);
  }
});

test("[UNIT] queue deterministic dedupe jobId generation", () => {
  const id1 = buildDedupeJobId("uid123", "video_render", "vid_abc");
  const id2 = buildDedupeJobId("uid123", "video_render", "vid_abc");
  assert.equal(id1, id2);
  assert.equal(buildDedupeJobId("uid123", "trend_research", undefined), undefined);
  assert.equal(buildDedupeJobId("uid123", "video_render", "vid_abc", "30 19 * * *"), undefined);
});

test("[UNIT] video & voice providers report exact missing environment variables when unconfigured", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sakib-unit-"));
  try {
    const vp = new HttpVideoGenerationProvider();
    assert.equal(vp.isConfigured(), false);
    assert.deepEqual(vp.missingEnvVars(), ["VIDEO_PROVIDER_API_KEY", "VIDEO_PROVIDER_ENDPOINT"]);
    await assert.rejects(
      () => vp.generateClip({ prompt: "test", aspectRatio: "9:16", durationSec: 4, workDir, outputPath: path.join(workDir, "s.mp4"), sceneIndex: 0 }),
      ProviderNotConfiguredError
    );

    const ap = new ConfigurableVoiceProvider({ provider: "elevenlabs" });
    assert.equal(ap.isConfigured(), false);
    assert.deepEqual(ap.missingEnvVars(), ["VOICE_PROVIDER_API_KEY (or ELEVENLABS_API_KEY)", "ELEVENLABS_VOICE_ID"]);
    await assert.rejects(
      () => ap.synthesizeSpeech({ text: "hello", language: "Bengali", workDir, outputPath: path.join(workDir, "v.mp3") }),
      ProviderNotConfiguredError
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("[SIMULATED] video provider async polling adapter downloads MP4 cleanly", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sakib-sim-vid-"));
  const fakeMp4 = Buffer.alloc(12_000, 0x42);
  let calls = 0;
  const mockFetch = async (url) => {
    calls++;
    const u = String(url);
    if (calls === 1 && u.endsWith("/generate")) {
      return new Response(JSON.stringify({ id: "job-42", status: "queued" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.endsWith("/generate/job-42")) {
      return new Response(
        JSON.stringify({ status: "completed", videoUrl: "https://cdn.example.com/out.mp4" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(fakeMp4, { status: 200, headers: { "content-type": "video/mp4" } });
  };
  try {
    const vp = new HttpVideoGenerationProvider({
      apiKey: "test-key",
      endpoint: "https://api.example.com/generate",
      pollIntervalMs: 1,
      maxPollAttempts: 3,
      fetchImpl: mockFetch,
    });
    const res = await vp.generateClip({
      prompt: "Futuristic skyline",
      aspectRatio: "9:16",
      durationSec: 5,
      workDir,
      outputPath: path.join(workDir, "scene_0.mp4"),
      sceneIndex: 0,
    });
    assert.equal(res.bytes, 12_000);
    assert.equal(res.externalJobId, "job-42");
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("[SIMULATED] voice provider ElevenLabs adapter writes returned MP3 bytes", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sakib-sim-voice-"));
  const fakeMp3 = Buffer.alloc(4_096, 0x33);
  const mockFetch = async (url) => {
    assert.match(String(url), /api\.elevenlabs\.io\/v1\/text-to-speech\/voice_123/);
    return new Response(fakeMp3, { status: 200, headers: { "content-type": "audio/mpeg" } });
  };
  try {
    const ap = new ConfigurableVoiceProvider({
      provider: "elevenlabs",
      apiKey: "el-test-key",
      voiceId: "voice_123",
      fetchImpl: mockFetch,
    });
    const res = await ap.synthesizeSpeech({
      text: "স্বাগতম SAKIB AI তে।",
      language: "Bengali",
      workDir,
      outputPath: path.join(workDir, "narration.mp3"),
    });
    assert.equal(res.bytes, 4_096);
    assert.ok(fs.existsSync(res.outputPath));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("[SIMULATED] Express router mount order, auth gates, missingEnv diagnostics, approval & Zod gates", async () => {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.get("/health", async (_req, res) => {
    const sakib = await getSakibHealthMetadata();
    res.json({ status: "ok", service: "myraa-super-brain-backend", appCheckAutoRegistrarConfigured: true, ...sakib });
  });
  app.use(sakibPublicOAuthCallbackRouter);
  app.use((req, res, next) => {
    if (req.headers["x-test-uid"]) {
      req.uid = String(req.headers["x-test-uid"]);
      return next();
    }
    res.status(401).json({ error: "Missing Bearer Firebase ID token.", errorCode: "FIREBASE_AUTH_REQUIRED" });
  });
  app.use(sakibProtectedRouter);

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();

  const send = (method, urlPath, headers = {}, body = null) =>
    new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: urlPath,
          method,
          headers: {
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        },
        (res) => {
          let buf = "";
          res.on("data", (c) => (buf += c));
          res.on("end", () => resolve({ status: res.statusCode, body: buf }));
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  try {
    const h = await send("GET", "/health");
    assert.equal(h.status, 200);
    const hj = JSON.parse(h.body);
    assert.equal(hj.service, "myraa-super-brain-backend");
    assert.equal(hj.sakibModuleInstalled, true);
    assert.ok(Array.isArray(hj.videoProviderMissingEnv));
    assert.ok(Array.isArray(hj.voiceProviderMissingEnv));
    assert.ok(Array.isArray(hj.oauthMissingEnv));

    const cb = await send("GET", "/api/oauth/youtube/callback");
    assert.equal(cb.status, 400);

    for (const [m, p] of [
      ["GET", "/api/sakib/status"],
      ["GET", "/api/providers/status"],
      ["POST", "/api/oauth/youtube/start"],
      ["GET", "/api/youtube/channel"],
      ["GET", "/api/youtube/trends?region=BD"],
      ["GET", "/api/youtube/videos"],
      ["GET", "/api/youtube/comments"],
      ["POST", "/api/youtube/comments/reply"],
      ["POST", "/api/videos/render"],
      ["POST", "/api/videos/upload"],
      ["POST", "/api/thumbnails/register"],
      ["POST", "/api/jobs/enqueue"],
      ["POST", "/api/jobs/abc/retry"],
      ["DELETE", "/api/jobs/abc"],
      ["POST", "/api/community/publish"],
    ]) {
      const r = await send(m, p);
      assert.equal(r.status, 401, `${m} ${p} should require auth`);
    }

    const ps = await send("GET", "/api/providers/status", { "x-test-uid": "owner1" });
    assert.equal(ps.status, 200);
    const psj = JSON.parse(ps.body);
    assert.equal(psj.communityPublishSupported, false);
    assert.ok(psj.videoProviderMissingEnv.includes("VIDEO_PROVIDER_API_KEY"));

    const vr = await send("POST", "/api/videos/render", { "x-test-uid": "owner1" }, { videoId: "v1", title: "Test", format: "Short", language: "Bengali" });
    assert.equal(vr.status, 503);
    const vrj = JSON.parse(vr.body);
    assert.equal(vrj.code, "PROVIDER_NOT_CONFIGURED");
    assert.ok(vrj.missingEnv.includes("VIDEO_PROVIDER_ENDPOINT"));
    assert.ok(vrj.missingEnv.includes("FIREBASE_STORAGE_BUCKET"));

    const cr = await send("POST", "/api/youtube/comments/reply", { "x-test-uid": "owner1" }, { parentCommentId: "cmt123", replyText: "Thanks", ownerApproved: false });
    assert.equal(cr.status, 403);
    assert.equal(JSON.parse(cr.body).code, "APPROVAL_REQUIRED");

    const up = await send("POST", "/api/videos/upload", { "x-test-uid": "owner1" }, { videoId: "x" });
    assert.equal(up.status, 400);
  } finally {
    server.close();
  }
});

test("[REAL LOCAL FFMPEG] Full video concat + audio ducking + UTF-8 SRT subtitles + ffprobe check", async (t) => {
  const available = await checkFfmpegAvailable();
  if (!available) {
    t.skip("FFmpeg binary not installed on host");
    return;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sakib-ffmpeg-test-"));
  try {
    const clip0 = path.join(workDir, "clip0.mp4");
    const clip1 = path.join(workDir, "clip1.mp4");
    const narr = path.join(workDir, "narr.wav");
    const bgm = path.join(workDir, "bgm.wav");
    const sub = writeSrtFileConfined(workDir, path.join(workDir, "captions.srt"), "SAKIB AI Automation Pipeline. Bengali & English test!", 2);

    await execFileAsync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=640x1136:rate=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip0]);
    await execFileAsync("ffmpeg", ["-y", "-f", "lavfi", "-i", "smptebars=duration=1:size=640x1136:rate=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip1]);
    await execFileAsync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", narr]);
    await execFileAsync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=2", bgm]);

    const out = path.join(workDir, "final.mp4");
    const rendered = await renderVideoWithFfmpeg({
      workDir,
      clipPaths: [clip0, clip1],
      narrationPath: narr,
      musicPath: bgm,
      subtitlePath: sub,
      outputPath: out,
      isShort: true,
    });
    assert.ok(rendered.bytes > 10_000, `Expected >10KB MP4, got ${rendered.bytes}`);

    const info = await probeMediaFile(rendered.outputPath);
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);
    assert.equal(info.width, 1080);
    assert.equal(info.height, 1920);
    assert.equal(info.videoCodec, "h264");
    assert.equal(info.audioCodec, "aac");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("[REAL LOCAL] worker.js fails fast (exit 1) when REDIS_URL is missing", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [path.resolve("dist/worker.js")], {
      env: { ...process.env, REDIS_URL: "" },
    }),
    (err) => err.code === 1
  );
});
