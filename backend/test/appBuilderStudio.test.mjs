import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAiProviderRouter } from "../src/aiProviders.mjs";
import { MyraaAppProjectStore } from "../src/appBuilder/MyraaAppProjectStore.mjs";
import { parseGradleErrors } from "../src/appBuilder/MyraaGradleErrorParser.mjs";
import { MyraaProjectIntegrationEngine } from "../src/appBuilder/MyraaProjectIntegrationEngine.mjs";
import { buildProjectZipArchive } from "../src/appBuilder/MyraaZipExporter.mjs";
import { createFirebaseAuthVerifier } from "../src/auth.mjs";
import { createBuildQueueManager } from "../src/buildWorker.mjs";
import { createMyraaBackendServer } from "../src/server.mjs";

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

let server;
let baseUrl;
let tmpRoot;

before(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-studio-e2e-"));
  const artifactDir = path.join(tmpRoot, "artifacts");
  const studioDir = path.join(tmpRoot, "studio");
  const vaultDir = path.join(tmpRoot, "vault");

  // Deterministic mocked AI responses tailored to specialist prompts
  const fakeAiFetch = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(String(init.body || "{}"));
    const sys = String(body.messages?.[0]?.content || "");
    const userPrompt = String(body.messages?.[1]?.content || "");

    let replyJson = { summary: "ok", files: [] };

    if (sys.includes("Lead Android AI Architect")) {
      replyJson = {
        summary: "Dark Material 3 Compose chat app with Profile screen",
        screens: ["HomeScreen", "ProfileScreen"],
        uiFiles: ["app/src/main/java/com/myraa/pulsechat/ui/StudioTheme.kt"],
        logicFiles: ["app/src/main/java/com/myraa/pulsechat/MainActivity.kt"],
        backendFiles: ["app/build.gradle.kts", "app/src/main/AndroidManifest.xml"],
        dependencies: ["androidx.core:core-ktx:1.18.0"],
        permissions: ["android.permission.INTERNET"],
        uiPlan: "Neon dark Material 3 greeting + profile card",
        logicPlan: "MainActivity sets Compose content",
        backendPlan: "INTERNET permission and Compose dependencies"
      };
    } else if (sys.includes("Jetpack Compose UI Developer")) {
      replyJson = {
        summary: "Generated Compose UI screens",
        files: [
          {
            path: "app/src/main/java/com/myraa/pulsechat/ui/PulseScreens.kt",
            content: `package com.myraa.pulsechat.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun PulseWelcomeCard(title: String) {
    Column(modifier = Modifier.padding(16.dp)) {
        Text(text = title, style = MaterialTheme.typography.titleLarge)
    }
}
`
          }
        ]
      };
    } else if (sys.includes("Android Kotlin Developer")) {
      const brokenMode = userPrompt.includes("SIMULATE_COMPILE_BUG");
      replyJson = {
        summary: "Generated MainActivity entrypoint",
        files: [
          {
            path: "app/src/main/java/com/myraa/pulsechat/MainActivity.kt",
            content: `package com.myraa.pulsechat

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import com.myraa.pulsechat.ui.PulseWelcomeCard

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface {
                    ${brokenMode ? "NonExistentBrokenSymbol()" : 'PulseWelcomeCard(title = "PulseChat Studio App")'}
                }
            }
        }
    }
}
`
          }
        ]
      };
    } else if (sys.includes("Android Backend & Gradle Configuration Developer")) {
      replyJson = {
        summary: "Generated Manifest and Gradle config",
        files: [
          {
            path: "app/src/main/res/values/strings.xml",
            content: `<resources><string name="app_name">PulseChat</string></resources>\n`
          }
        ]
      };
    } else if (sys.includes("Security & Play Policy Reviewer")) {
      replyJson = {
        approved: true,
        securityNotes: ["Verified clean permissions and zero embedded API keys."],
        files: []
      };
    } else if (sys.includes("Senior Android Code Reviewer")) {
      replyJson = {
        approved: true,
        reviewNotes: ["Verified package imports across MainActivity and ui/PulseScreens.kt."],
        files: []
      };
    } else if (sys.includes("Build Fixer Specialist")) {
      replyJson = {
        summary: "Replaced undefined NonExistentBrokenSymbol() call with PulseWelcomeCard",
        files: [
          {
            path: "app/src/main/java/com/myraa/pulsechat/MainActivity.kt",
            content: `package com.myraa.pulsechat

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import com.myraa.pulsechat.ui.PulseWelcomeCard

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface {
                    PulseWelcomeCard(title = "Repaired by MYRAA Build Fixer")
                }
            }
        }
    }
}
`
          }
        ]
      };
    }

    if (u.includes("api.groq.com") || u.includes("openrouter.ai") || u.includes("integrate.api.nvidia.com")) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(replyJson) } }],
          usage: { prompt_tokens: 40, completion_tokens: 80 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const env = {
    ...process.env,
    GROQ_API_KEY: "gsk_mocked_unit_test_groq_key_12345",
    OPENROUTER_API_KEY: "sk-or-v1-mocked_openrouter_key_12345",
    NVIDIA_NIM_API_KEY: "nvapi-mocked_nim_key_12345"
  };

  const verifyAuth = createFirebaseAuthVerifier({ allowEmulatorTokens: true });
  const aiRouter = createAiProviderRouter({ env, fetchImpl: fakeAiFetch, vaultDir });
  const buildManager = createBuildQueueManager({
    env,
    artifactDir,
    buildTimeoutMs: 180_000
  });
  const studioStore = new MyraaAppProjectStore({ studioDir, env });

  server = createMyraaBackendServer({
    verifyAuth,
    aiRouter,
    buildManager,
    studioStore
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

test("[Mocked/Unit] Gradle error parser extracts kotlinc, gradle DSL, and aapt2 file+line errors accurately", () => {
  const sampleLog = [
    "> Task :app:compileDebugKotlin FAILED",
    "e: file:///tmp/myraa-build-job_abc123/app/src/main/java/com/myraa/app/MainActivity.kt:19:13 Unresolved reference: FooBar",
    "ERROR: /tmp/myraa-build-job_abc123/app/src/main/res/values/strings.xml:4: AAPT: error: resource not found",
    "Build file '/tmp/myraa-build-job_abc123/app/build.gradle.kts' line: 28",
    "Unexpected tokens (use ';' to separate expressions on the same line)"
  ].join("\n");

  const parsed = parseGradleErrors(sampleLog);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].file, "app/src/main/java/com/myraa/app/MainActivity.kt");
  assert.equal(parsed[0].line, 19);
  assert.equal(parsed[0].tool, "kotlinc");
  assert.match(parsed[0].message, /Unresolved reference/);
  assert.equal(parsed[1].file, "app/src/main/res/values/strings.xml");
  assert.equal(parsed[1].tool, "aapt2");
  assert.equal(parsed[2].file, "app/build.gradle.kts");
  assert.equal(parsed[2].line, 28);
});

test("[Mocked/Unit] ProjectIntegrationEngine detects duplicate Kotlin symbols, secret leaks, and deduplicates Gradle dependencies", () => {
  const engine = new MyraaProjectIntegrationEngine();
  const res = engine.integrate({
    project: {
      name: "DupTest",
      packageName: "com.myraa.duptest",
      compileSdk: 36,
      minSdk: 24,
      targetSdk: 36
    },
    existingFiles: [
      {
        path: "app/build.gradle.kts",
        content: `plugins { id("com.android.application") }\nandroid { compileSdk = 36\nbuildFeatures { compose = true } }\ndependencies {\n  implementation("androidx.core:core-ktx:1.18.0")\n  implementation("androidx.core:core-ktx:1.18.0")\n}\n`
      },
      {
        path: "app/src/main/java/com/myraa/duptest/A.kt",
        content: `package com.myraa.duptest\nclass DuplicateVm {}\n`
      },
      {
        path: "app/src/main/java/com/myraa/duptest/B.kt",
        content: `package com.myraa.duptest\nclass DuplicateVm {}\nval leaked = "gsk_1234567890abcdefghij"\n`
      }
    ],
    incremental: false
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("Duplicate definition 'DuplicateVm'")));
  assert.ok(res.errors.some((e) => e.includes("Groq API key detected")));
  assert.ok(res.warnings.some((w) => w.includes("Removed duplicate Gradle dependency")));
  const gradleFile = res.files.find((f) => f.path === "app/build.gradle.kts");
  assert.equal(gradleFile.content.match(/core-ktx/g).length, 1);
  assert.ok(gradleFile.content.includes("org.jetbrains.kotlin.plugin.compose"));
});

test("[Mocked/Unit] Pure Node ZIP exporter produces a valid PKZIP archive with central directory & EOCD", () => {
  const buf = buildProjectZipArchive(
    [
      { path: "settings.gradle.kts", content: 'rootProject.name = "MyApp"\n' },
      { path: "app/src/main/AndroidManifest.xml", content: "<manifest/>" }
    ],
    { rootDir: "myapp" }
  );
  assert.equal(buf[0], 0x50);
  assert.equal(buf[1], 0x4b);
  assert.equal(buf[2], 0x03);
  assert.equal(buf[3], 0x04);
  assert.ok(buf.includes(Buffer.from("myapp/settings.gradle.kts")));
  assert.ok(buf.includes(Buffer.from("myapp/app/src/main/AndroidManifest.xml")));
  // End-of-Central-Directory signature PK\x05\x06 at last 22 bytes
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
});

test("[Mocked AI + Server] Studio workspace enforces user ownership (403), snapshots/restore, and Multi-AI SSE team generation", async () => {
  const alice = makeEmulatorJwt("alice_studio");
  const bob = makeEmulatorJwt("bob_studio");

  // 1. Create Studio project
  const createRes = await fetch(`${baseUrl}/v1/studio/projects`, {
    method: "POST",
    headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "PulseChat",
      packageName: "com.myraa.pulsechat",
      compileSdk: 36,
      minSdk: 24,
      targetSdk: 36
    })
  });
  assert.equal(createRes.status, 201);
  const { project } = await createRes.json();
  assert.ok(project.projectId.startsWith("studio_"));
  assert.equal(project.snapshots.length, 1);

  // 2. Cross-user access denied (403)
  const bobGet = await fetch(`${baseUrl}/v1/studio/projects/${project.projectId}`, {
    headers: { Authorization: `Bearer ${bob}` }
  });
  assert.equal(bobGet.status, 403);

  // 3. Multi-AI Development Team generation via SSE stream (using mocked Groq/OpenRouter/NVIDIA)
  const streamRes = await fetch(`${baseUrl}/v1/studio/projects/${project.projectId}/stream`, {
    method: "POST",
    headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: "Create a modern Compose chat screen with PulseWelcomeCard",
      mode: "CREATE"
    })
  });
  assert.equal(streamRes.status, 200);
  const sseText = await streamRes.text();
  assert.ok(sseText.includes("AI Architect"));
  assert.ok(sseText.includes('"done":true'));

  // 4. Reload project and verify files + auto-backup + integration snapshot + ZIP export
  const afterGenRes = await fetch(`${baseUrl}/v1/studio/projects/${project.projectId}`, {
    headers: { Authorization: `Bearer ${alice}` }
  });
  const afterGen = (await afterGenRes.json()).project;
  assert.ok(afterGen.files.some((f) => f.path.endsWith("PulseScreens.kt")));
  assert.ok(afterGen.snapshots.length >= 3); // initial + auto-backup + generated
  assert.ok(afterGen.teamLog[0].roles.length === 6);

  // 5. Restore initial v1 snapshot -> verify backup preserved and PulseScreens.kt removed cleanly
  const initialSnap = afterGen.snapshots.find((s) => s.versionNumber === 1);
  const restoreRes = await fetch(
    `${baseUrl}/v1/studio/projects/${project.projectId}/snapshots/${initialSnap.snapshotId}/restore`,
    { method: "POST", headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" }, body: "{}" }
  );
  assert.equal(restoreRes.status, 200);
  const restored = (await restoreRes.json()).project;
  assert.equal(restored.files.some((f) => f.path.endsWith("PulseScreens.kt")), false);

  // 6. Export ZIP archive
  const zipRes = await fetch(`${baseUrl}/v1/studio/projects/${project.projectId}/export`, {
    headers: { Authorization: `Bearer ${alice}` }
  });
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get("content-type"), "application/zip");
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf[0], 0x50);
  assert.equal(zipBuf[1], 0x4b);
});

const realAndroidToolchainReady =
  createBuildQueueManager({ env: process.env }).getCapabilities().apkBuildReady;

test(
  "[REAL Gradle Toolchain + Mocked Build Fixer] Compiles a real failing Android build, auto-repairs with AI, and produces a verified downloadable APK",
  { skip: !realAndroidToolchainReady && "Requires Java, Android SDK, Gradle, and apksigner; unavailable on this host." },
  async () => {
  const alice = makeEmulatorJwt("alice_builder");

  // Create fresh project
  const created = (
    await (
      await fetch(`${baseUrl}/v1/studio/projects`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "PulseChat",
          packageName: "com.myraa.pulsechat",
          compileSdk: 36,
          minSdk: 24,
          targetSdk: 36
        })
      })
    ).json()
  ).project;

  // Check real worker capabilities
  const caps = await (
    await fetch(`${baseUrl}/v1/builds/capabilities`, {
      headers: { Authorization: `Bearer ${alice}` }
    })
  ).json();
  assert.equal(caps.apkBuildReady, true, `Expected real Gradle & Android SDK in container: ${JSON.stringify(caps)}`);

  // Generate project WITH intentional SIMULATE_COMPILE_BUG in MainActivity.kt
  const genRes = await fetch(`${baseUrl}/v1/studio/projects/${created.projectId}/generate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: "Build PulseChat app SIMULATE_COMPILE_BUG",
      mode: "CREATE"
    })
  });
  assert.equal(genRes.status, 200);

  // Run Build & Auto-Repair (real Gradle fails on NonExistentBrokenSymbol -> Build Fixer patches -> real Gradle builds verified APK!)
  const repairRes = await fetch(`${baseUrl}/v1/studio/projects/${created.projectId}/build-and-repair`, {
    method: "POST",
    headers: { Authorization: `Bearer ${alice}`, "content-type": "application/json" },
    body: JSON.stringify({ buildType: "DEBUG", maxRepairAttempts: 2 })
  });
  assert.equal(repairRes.status, 200);
  const outcome = await repairRes.json();

  assert.equal(outcome.repairAttempts.length, 1, `Expected 1 AI repair attempt, got: ${JSON.stringify(outcome.repairAttempts)}`);
  assert.equal(outcome.finalJob.status, "SUCCEEDED", `Logs:\n${outcome.finalJob.logs}\nErr:${outcome.finalJob.errorSummary}`);
  assert.ok(outcome.finalJob.artifact);
  assert.equal(outcome.finalJob.artifact.apkVerified, true);
  assert.equal(outcome.finalJob.artifact.sha256.length, 64);

  // Verify APK download matches SHA-256 checksum
  const apkRes = await fetch(`${baseUrl}${outcome.finalJob.artifact.downloadPath}`, {
    headers: { Authorization: `Bearer ${alice}` }
  });
  assert.equal(apkRes.status, 200);
  const apkBytes = Buffer.from(await apkRes.arrayBuffer());
  assert.equal(apkBytes.length, outcome.finalJob.artifact.sizeBytes);
  const actualSha = crypto.createHash("sha256").update(apkBytes).digest("hex");
  assert.equal(actualSha, outcome.finalJob.artifact.sha256);
});
