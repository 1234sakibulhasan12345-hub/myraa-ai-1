import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Clean isolated env (no live external credentials)
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
process.env.ALLOW_EMULATOR_TOKENS = "true";
process.env.REQUIRE_APP_CHECK = "false";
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
delete process.env.BUILD_WORKER_URL;

import { createMyraaBackendServer } from "../src/server.mjs";

function makeEmulatorJwt(uid, email = "owner@test.local") {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: uid,
      user_id: uid,
      email,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString("base64url");
  return `${header}.${payload}.`;
}

test("[REGRESSION] Merged MYRAA server.mjs preserves all MYRAA routes + CORS + auth and serves SAKIB pure HTTP routes", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-sakib-merged-"));
  const server = createMyraaBackendServer({
    keyVaultOptions: { storagePath: path.join(tmpDir, "vault.json"), masterSecret: crypto.randomBytes(32).toString("hex") },
    studioStoreOptions: { storagePath: path.join(tmpDir, "studio.json") },
    buildWorkRoot: path.join(tmpDir, "builds"),
    artifactDir: path.join(tmpDir, "artifacts"),
    allowedOrigins: ["https://allowed.myraa.test"],
    allowLocalDev: false,
    allowEmulatorTokens: true,
    requireAppCheck: false,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = makeEmulatorJwt("owner_merged_uid");
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  try {
    // 1. Merged /health keeps ALL MYRAA fields + ALL SAKIB metadata
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.service, "myraa-super-brain-backend");
    assert.equal(typeof health.appCheckAutoRegistrarConfigured, "boolean");
    assert.equal(typeof health.buildWorkerConfigured, "boolean");
    assert.equal(health.corsAllowlistCount, 1);
    assert.equal(typeof health.timestampEpochMs, "number");
    assert.equal(health.sakibModuleInstalled, true);
    assert.equal(health.communityPublishSupported, false);
    assert.equal(typeof health.ffmpegAvailable, "boolean");

    // 2. Strict MYRAA CORS preflight preserved (never wildcard '*')
    const okPreflight = await fetch(`${baseUrl}/api/providers/status`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://allowed.myraa.test",
        "Access-Control-Request-Method": "GET",
      },
    });
    assert.equal(okPreflight.status, 204);
    assert.equal(okPreflight.headers.get("access-control-allow-origin"), "https://allowed.myraa.test");

    const badPreflight = await fetch(`${baseUrl}/api/providers/status`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "GET",
      },
    });
    assert.equal(badPreflight.status, 403);

    // 3. Public SAKIB OAuth callback bypasses Firebase Auth and escapes XSS
    const cbRes = await fetch(`${baseUrl}/api/oauth/youtube/callback`);
    assert.equal(cbRes.status, 400);
    assert.match(await cbRes.text(), /Missing OAuth code or state parameter/);

    const xssRes = await fetch(
      `${baseUrl}/api/oauth/youtube/callback?error=${encodeURIComponent("<img src=x onerror=alert(1)>")}`
    );
    assert.equal(xssRes.status, 400);
    const xssHtml = await xssRes.text();
    assert.doesNotMatch(xssHtml, /<img/);
    assert.match(xssHtml, /&lt;img/);

    // 4. Both MYRAA /v1/* and SAKIB /api/* protected routes enforce Firebase Auth (401)
    for (const p of [
      "/v1/providers/status",
      "/v1/builds/capabilities",
      "/v1/studio/projects",
      "/api/providers/status",
      "/api/sakib/status",
      "/api/jobs",
    ]) {
      const r = await fetch(`${baseUrl}${p}`);
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${p}`);
      const b = await r.json();
      assert.equal(b.errorCode, "FIREBASE_AUTH_REQUIRED");
    }

    // 5. Existing MYRAA endpoints stay intact
    const myraaProvRes = await fetch(`${baseUrl}/v1/providers/status`, { headers: authHeaders });
    assert.equal(myraaProvRes.status, 200);
    const myraaProv = await myraaProvRes.json();
    assert.ok(Array.isArray(myraaProv.providers) && myraaProv.providers.length > 0);

    const appCheckRes = await fetch(`${baseUrl}/v1/appcheck/registrar/status`, { headers: authHeaders });
    assert.equal(appCheckRes.status, 200);

    const capsRes = await fetch(`${baseUrl}/v1/builds/capabilities`, { headers: authHeaders });
    assert.equal(capsRes.status, 200);

    const studioRes = await fetch(`${baseUrl}/v1/studio/projects`, { headers: authHeaders });
    assert.equal(studioRes.status, 200);
    const studioData = await studioRes.json();
    assert.ok(Array.isArray(studioData.projects));

    // 6. SAKIB protected endpoints run through MYRAA's real server.mjs
    const sakibProvRes = await fetch(`${baseUrl}/api/providers/status`, { headers: authHeaders });
    assert.equal(sakibProvRes.status, 200);
    const sakibProv = await sakibProvRes.json();
    assert.equal(sakibProv.communityPublishSupported, false);
    assert.equal(sakibProv.oauthConfigured, false);

    const renderRes = await fetch(`${baseUrl}/api/videos/render`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ videoId: "vid_reg", title: "Regression Check", format: "Short", language: "Bengali" }),
    });
    assert.equal(renderRes.status, 503);
    assert.equal((await renderRes.json()).code, "PROVIDER_NOT_CONFIGURED");

    const replyRes = await fetch(`${baseUrl}/api/youtube/comments/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ parentCommentId: "UgxReg123", replyText: "Thanks!", ownerApproved: false }),
    });
    assert.equal(replyRes.status, 403);
    assert.equal((await replyRes.json()).code, "APPROVAL_REQUIRED");

    const commRes = await fetch(`${baseUrl}/api/community/publish`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ postType: "Text", content: "Status update" }),
    });
    assert.equal(commRes.status, 501);
    assert.equal((await commRes.json()).code, "YOUTUBE_COMMUNITY_API_UNSUPPORTED");

    // 7. Unknown route still returns MYRAA's 404
    const notFound = await fetch(`${baseUrl}/v1/does-not-exist`, { headers: authHeaders });
    assert.equal(notFound.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("[REGRESSION] Separate verifySakibAuth hook isolates SAKIB token audience from MYRAA verifyAuth", async () => {
  const seen = { myraa: 0, sakib: 0 };
  const server = createMyraaBackendServer({
    verifyAuth: async () => {
      seen.myraa += 1;
      return { uid: "myraa_uid", email: "myraa@test.local" };
    },
    verifySakibAuth: async () => {
      seen.sakib += 1;
      return { uid: "sakib_uid", email: "sakib@test.local" };
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await fetch(`${baseUrl}/v1/builds/capabilities`);
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${baseUrl}/api/providers/status`);
    assert.equal(r2.status, 200);
    assert.equal(seen.myraa, 1);
    assert.equal(seen.sakib, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
