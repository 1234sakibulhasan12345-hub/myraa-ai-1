import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAiProviderRouter } from "../src/aiProviders.mjs";
import { MyraaAppProjectStore } from "../src/appBuilder/MyraaAppProjectStore.mjs";
import { createFirebaseAuthVerifier } from "../src/auth.mjs";
import {
  CANONICAL_ANDROID_SDK_ROOT,
  createBuildQueueManager,
  resolveDefaultSdkRoot
} from "../src/buildWorker.mjs";
import { createMyraaBackendServer } from "../src/server.mjs";
import { createMyraaWorkerServer } from "../src/workerServer.mjs";

function makeEmulatorJwt(uid) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: uid,
      user_id: uid,
      email: `${uid}@myraa.test`,
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  ).toString("base64url");
  return `${header}.${payload}.`;
}

test("resolveDefaultSdkRoot defaults to /opt/android-sdk when explicit env is absent and honors verified Docker env", () => {
  // Explicit env pointing to nonexistent Docker path still resolves canonically without falling back to /opt/android/sdk
  const missingEnvSdk = resolveDefaultSdkRoot(
    { androidSdkRoot: CANONICAL_ANDROID_SDK_ROOT },
    { ANDROID_HOME: "/opt/android-sdk", ANDROID_SDK_ROOT: "/opt/android-sdk" }
  );
  assert.equal(missingEnvSdk, "/opt/android-sdk");

  const unconfiguredManager = createBuildQueueManager({
    androidSdkRoot: "/opt/android-sdk",
    env: {
      PATH: "",
      JAVA_HOME: "",
      ANDROID_HOME: "/opt/android-sdk",
      ANDROID_SDK_ROOT: "/opt/android-sdk"
    }
  });
  const caps = unconfiguredManager.getCapabilities();
  assert.equal(caps.sdkRoot, "/opt/android-sdk");
  assert.equal(caps.androidHome, "/opt/android-sdk");
  assert.equal(caps.androidSdkRoot, "/opt/android-sdk");
  assert.equal(caps.apkBuildReady, false);
  assert.ok(caps.missingTools.length >= 3);
});

test("Dedicated workerServer.mjs starts independently, identifies as myraa-apk-build-worker, and matches Dockerfile CMD", async () => {
  const dockerfile = await fs.readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /CMD\s+\[\s*"node"\s*,\s*"src\/workerServer\.mjs"\s*\]/);
  assert.doesNotMatch(dockerfile, /CMD\s+\[\s*"node"\s*,\s*"src\/server\.mjs"\s*\]/);

  // Boot the real CLI process using exact Dockerfile CMD relative entrypoint (node src/workerServer.mjs)
  const backendDir = path.resolve(new URL("..", import.meta.url).pathname);
  const chosenPort = 18080 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["src/workerServer.mjs"], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: String(chosenPort),
      ALLOW_EMULATOR_TOKENS: "true",
      REQUIRE_APP_CHECK: "true"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const workerUrl = `http://127.0.0.1:${chosenPort}`;
  try {
    const deadline = Date.now() + 10_000;
    while (!stdout.includes("MYRAA APK Build Worker listening") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(stdout, /MYRAA APK Build Worker listening on :\d+/, `stderr: ${stderr}`);
    assert.doesNotMatch(stdout, /MYRAA Backend & APK Build Server/);

    const healthRes = await fetch(`${workerUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.service, "myraa-apk-build-worker");
    assert.notEqual(health.service, "myraa-super-brain-backend");
    assert.equal("buildWorkerConfigured" in health, false);

    // Unauthenticated /v1/* requests must be rejected
    const unauthCaps = await fetch(`${workerUrl}/v1/builds/capabilities`);
    assert.equal(unauthCaps.status, 401);

    // Authenticated without App Check must be rejected when REQUIRE_APP_CHECK=true
    const alice = makeEmulatorJwt("worker_cli_alice");
    const noAppCheckCaps = await fetch(`${workerUrl}/v1/builds/capabilities`, {
      headers: { Authorization: `Bearer ${alice}` }
    });
    assert.equal(noAppCheckCaps.status, 401);

    // Authenticated + App Check returns worker capabilities
    const okCapsRes = await fetch(`${workerUrl}/v1/builds/capabilities`, {
      headers: {
        Authorization: `Bearer ${alice}`,
        "X-Firebase-AppCheck": makeEmulatorJwt("valid_app_check")
      }
    });
    assert.equal(okCapsRes.status, 200);
    const okCaps = await okCapsRes.json();
    assert.equal(okCaps.workerMode, "DEDICATED_DOCKER_WORKER");

    // Super Brain / provider / studio routes do NOT exist on dedicated build worker
    const mainRouteRes = await fetch(`${workerUrl}/v1/providers/status`, {
      headers: {
        Authorization: `Bearer ${alice}`,
        "X-Firebase-AppCheck": makeEmulatorJwt("valid_app_check")
      }
    });
    assert.equal(mainRouteRes.status, 404);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("close", resolve));
  }
});

test("Node backend without SDK rejects APK build preflight with 503 BEFORE queuing", async () => {
  const studioDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-nosdk-studio-"));
  const noSdkBuildManager = createBuildQueueManager({
    androidSdkRoot: "/opt/android-sdk",
    gradleBin: "/nonexistent/gradle",
    apksignerBin: "/opt/android-sdk/build-tools/36.0.0/apksigner",
    env: {
      PATH: "",
      JAVA_HOME: "",
      ANDROID_HOME: "/opt/android-sdk",
      ANDROID_SDK_ROOT: "/opt/android-sdk"
    }
  });

  const server = createMyraaBackendServer({
    verifyAuth: createFirebaseAuthVerifier({ allowEmulatorTokens: true }),
    aiRouter: createAiProviderRouter({ env: {} }),
    buildManager: noSdkBuildManager,
    studioStore: new MyraaAppProjectStore({ studioDir, env: {} }),
    workerUrl: ""
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const alice = makeEmulatorJwt("alice_nosdk");

  try {
    const capRes = await fetch(`${url}/v1/builds/capabilities`, {
      headers: { Authorization: `Bearer ${alice}` }
    });
    assert.equal(capRes.status, 200);
    const caps = await capRes.json();
    assert.equal(caps.apkBuildReady, false);
    assert.equal(caps.sdkRoot, "/opt/android-sdk");

    const projRes = await fetch(`${url}/v1/studio/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "NoSdkApp", packageName: "com.myraa.nosdk" })
    });
    const { project } = await projRes.json();

    const buildRes = await fetch(`${url}/v1/studio/projects/${project.projectId}/build`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
      body: JSON.stringify({ buildType: "DEBUG" })
    });
    assert.equal(buildRes.status, 503);
    const buildErr = await buildRes.json();
    assert.equal(buildErr.errorCode, "BUILD_WORKER_NOT_READY");
    assert.match(buildErr.error, /BUILD_WORKER_URL/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(studioDir, { recursive: true, force: true }).catch(() => {});
  }
});

const realAndroidToolchainReady =
  createBuildQueueManager({ env: process.env }).getCapabilities().apkBuildReady;

test(
  "SDK-less Node API backend forwards capabilities, real Gradle APK builds, polling, and signed APK download to dedicated Worker URL",
  { skip: !realAndroidToolchainReady && "Requires Java, Android SDK, Gradle, and apksigner; unavailable on this host." },
  async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-worker-proxy-e2e-"));
  const workerArtifactDir = path.join(tmpRoot, "worker-artifacts");
  const nodeStudioDir = path.join(tmpRoot, "node-studio");

  // 1. Dedicated Worker Server (createMyraaWorkerServer with real SDK/Java/Gradle/apksigner + App Check enforcement)
  const workerAuth = createFirebaseAuthVerifier({
    allowEmulatorTokens: true,
    requireAppCheck: true
  });
  const realWorkerBuildManager = createBuildQueueManager({
    env: process.env,
    artifactDir: workerArtifactDir,
    buildTimeoutMs: 180_000
  });
  const workerServer = createMyraaWorkerServer({
    verifyAuth: workerAuth,
    buildManager: realWorkerBuildManager
  });
  await new Promise((resolve) => workerServer.listen(0, "127.0.0.1", resolve));
  const workerBaseUrl = `http://127.0.0.1:${workerServer.address().port}`;

  // 2. SDK-less Node API Backend wired with BUILD_WORKER_URL -> workerBaseUrl
  const sdkLessNodeManager = createBuildQueueManager({
    androidSdkRoot: "/opt/android-sdk",
    gradleBin: "/nonexistent/gradle",
    env: { PATH: "", JAVA_HOME: "" }
  });
  assert.equal(sdkLessNodeManager.getCapabilities().apkBuildReady, false);

  const nodeServer = createMyraaBackendServer({
    verifyAuth: createFirebaseAuthVerifier({ allowEmulatorTokens: true, requireAppCheck: true }),
    aiRouter: createAiProviderRouter({ env: {} }),
    buildManager: sdkLessNodeManager,
    studioStore: new MyraaAppProjectStore({ studioDir: nodeStudioDir, env: {} }),
    workerUrl: workerBaseUrl
  });
  await new Promise((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));
  const nodeBaseUrl = `http://127.0.0.1:${nodeServer.address().port}`;

  const aliceToken = makeEmulatorJwt("alice_worker_proxy");
  const bobToken = makeEmulatorJwt("bob_worker_proxy");
  const appCheckToken = makeEmulatorJwt("valid_app_check_attestation");
  const aliceHeaders = {
    Authorization: `Bearer ${aliceToken}`,
    "X-Firebase-AppCheck": appCheckToken,
    "content-type": "application/json"
  };

  try {
    // Node /health reports buildWorkerConfigured=true
    const health = await (await fetch(`${nodeBaseUrl}/health`)).json();
    assert.equal(health.buildWorkerConfigured, true);

    // Node /v1/builds/capabilities reports actual Worker readiness (NOT Node's missing SDK!)
    const capRes = await fetch(`${nodeBaseUrl}/v1/builds/capabilities`, { headers: aliceHeaders });
    assert.equal(capRes.status, 200);
    const caps = await capRes.json();
    assert.equal(caps.apkBuildReady, true);
    assert.equal(caps.workerMode, "REMOTE_DOCKER_WORKER");
    assert.equal(caps.workerReachable, true);
    assert.equal(caps.platformsFound, true);
    assert.equal(caps.buildToolsFound, true);
    assert.equal(caps.apksignerFound, true);

    // Create Studio project on Node backend
    const createRes = await fetch(`${nodeBaseUrl}/v1/studio/projects`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        name: "WorkerDelegatedApp",
        packageName: "com.myraa.workerdelegated",
        compileSdk: 36,
        minSdk: 24,
        targetSdk: 36
      })
    });
    assert.equal(createRes.status, 201);
    const { project } = await createRes.json();

    // Dispatch Studio Build via Node API -> executes real Gradle on Worker Server!
    const startRes = await fetch(`${nodeBaseUrl}/v1/studio/projects/${project.projectId}/build`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ buildType: "DEBUG" })
    });
    assert.equal(startRes.status, 202);
    const { job: initialJob } = await startRes.json();
    assert.ok(initialJob.jobId);

    // Cross-user isolation preserved across proxy -> worker
    const bobPoll = await fetch(`${nodeBaseUrl}/v1/builds/${initialJob.jobId}`, {
      headers: { Authorization: `Bearer ${bobToken}`, "X-Firebase-AppCheck": appCheckToken }
    });
    assert.equal(bobPoll.status, 403);

    // Poll until real Gradle APK build completes on Worker
    let finalJob = initialJob;
    const deadline = Date.now() + 180_000;
    while (finalJob.status !== "SUCCEEDED" && finalJob.status !== "FAILED" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const pollRes = await fetch(`${nodeBaseUrl}/v1/builds/${initialJob.jobId}`, {
        headers: aliceHeaders
      });
      assert.equal(pollRes.status, 200);
      finalJob = await pollRes.json();
    }

    assert.equal(
      finalJob.status,
      "SUCCEEDED",
      `Expected delegated worker APK build to succeed; logs:\n${finalJob.logs}\nErr:${finalJob.errorSummary}`
    );
    assert.ok(finalJob.artifact);
    assert.equal(finalJob.artifact.apkVerified, true);
    assert.equal(finalJob.artifact.signatureVerified, true);
    assert.equal(finalJob.artifact.sha256.length, 64);

    // Sync build result back into Studio project history
    const syncRes = await fetch(
      `${nodeBaseUrl}/v1/studio/projects/${project.projectId}/builds/${finalJob.jobId}/sync`,
      { method: "POST", headers: aliceHeaders, body: "{}" }
    );
    assert.equal(syncRes.status, 200);
    const synced = await syncRes.json();
    assert.equal(synced.project.buildHistory[0].status, "SUCCEEDED");

    // Download APK via Node proxy and verify ZIP magic + AndroidManifest.xml + DEX + SHA-256
    const apkRes = await fetch(`${nodeBaseUrl}${finalJob.artifact.downloadPath}`, {
      headers: aliceHeaders
    });
    assert.equal(apkRes.status, 200);
    const apkBytes = Buffer.from(await apkRes.arrayBuffer());
    assert.equal(apkBytes[0], 0x50);
    assert.equal(apkBytes[1], 0x4b);
    assert.equal(apkBytes[2], 0x03);
    assert.equal(apkBytes[3], 0x04);
    assert.ok(apkBytes.includes(Buffer.from("AndroidManifest.xml")));
    assert.ok(apkBytes.includes(Buffer.from("classes.dex")));
    const actualSha = crypto.createHash("sha256").update(apkBytes).digest("hex");
    assert.equal(actualSha, finalJob.artifact.sha256);
    assert.equal(apkRes.headers.get("x-artifact-sha256"), actualSha);

    // Shutdown worker -> /v1/builds/capabilities must honestly report unreachable, NOT ready
    await new Promise((resolve) => workerServer.close(resolve));
    const downCapsRes = await fetch(`${nodeBaseUrl}/v1/builds/capabilities`, {
      headers: aliceHeaders
    });
    assert.equal(downCapsRes.status, 200);
    const downCaps = await downCapsRes.json();
    assert.equal(downCaps.apkBuildReady, false);
    assert.equal(downCaps.workerReachable, false);
  } finally {
    await new Promise((resolve) => workerServer.close(resolve)).catch(() => {});
    await new Promise((resolve) => nodeServer.close(resolve)).catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
