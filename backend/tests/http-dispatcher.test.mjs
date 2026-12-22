import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";

// Clean isolated env (no live external credentials)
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

// Import directly through the ESM bridge to prove real ESM -> CJS interop
import {
  getSakibHealthMetadata,
  getProviderDiagnostics,
  isSakibProtectedPath,
  handleSakibPublicRequest,
  handleSakibProtectedRequest,
} from "../src/sakibHttpBridge.mjs";

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** Mimics MYRAA's existing Firebase Auth verifier returning { uid, email }. */
async function mockVerifyAuth(req) {
  const authHeader = req.headers.authorization || "";
  if (authHeader === "Bearer valid-test-token") {
    return { uid: "owner_test_uid", email: "owner@example.com" };
  }
  const err = new Error("Missing Bearer Firebase ID token.");
  err.statusCode = 401;
  err.errorCode = "FIREBASE_AUTH_REQUIRED";
  throw err;
}

async function withMockMyraaServer(run) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");

      // 1. Existing MYRAA GET /health preserved + merged with real SAKIB metadata
      if (req.method === "GET" && url.pathname === "/health") {
        const sakib = await getSakibHealthMetadata();
        sendJson(res, 200, {
          status: "ok",
          service: "myraa-super-brain-backend",
          appCheckAutoRegistrarConfigured: true,
          buildWorkerConfigured: true,
          corsAllowlistCount: 1,
          timestampEpochMs: Date.now(),
          ...sakib,
        });
        return;
      }

      // 2. Public OAuth callback BEFORE verifyAuth()
      if (await handleSakibPublicRequest(req, res, url)) {
        return;
      }

      // 3. Existing MYRAA global Firebase Auth check
      let authUser;
      try {
        authUser = await mockVerifyAuth(req);
      } catch (authErr) {
        sendJson(res, authErr.statusCode || 401, {
          error: authErr.message,
          errorCode: authErr.errorCode || "FIREBASE_AUTH_REQUIRED",
        });
        return;
      }

      // 4. Protected SAKIB AI routes (scoped strictly to authUser.uid)
      if (await handleSakibProtectedRequest(req, res, url, authUser)) {
        return;
      }

      // 5. Existing MYRAA routes remain untouched
      if (req.method === "GET" && url.pathname === "/api/myraa/existing-route") {
        sendJson(res, 200, { ok: true, source: "myraa-existing", uid: authUser.uid });
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal error" });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("[SIMULATED] Pure Node http.createServer() ESM bridge preserves MYRAA /health, public OAuth callback, auth gating, and fallthrough", async () => {
  assert.equal(isSakibProtectedPath("/api/providers/status"), true);
  assert.equal(isSakibProtectedPath("/api/oauth/youtube/callback"), false);
  assert.equal(isSakibProtectedPath("/api/myraa/existing-route"), false);
  assert.equal(getProviderDiagnostics().oauthConfigured, false);

  await withMockMyraaServer(async (baseUrl) => {
    // 1. /health keeps all existing MYRAA fields AND adds real SAKIB metadata
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.service, "myraa-super-brain-backend");
    assert.equal(health.appCheckAutoRegistrarConfigured, true);
    assert.equal(health.buildWorkerConfigured, true);
    assert.equal(health.corsAllowlistCount, 1);
    assert.equal(health.sakibModuleInstalled, true);
    assert.equal(health.communityPublishSupported, false);
    assert.equal(health.oauthConfigured, false);
    assert.equal(health.redisConfigured, false);
    assert.equal(typeof health.ffmpegAvailable, "boolean");

    // 2. Public OAuth callback is reachable WITHOUT Bearer token and validates missing code/state
    const cbRes = await fetch(`${baseUrl}/api/oauth/youtube/callback`);
    assert.equal(cbRes.status, 400);
    const cbHtml = await cbRes.text();
    assert.match(cbHtml, /Missing OAuth code or state parameter/);

    // 3. OAuth callback sanitizes provider error (no reflected XSS)
    const cbErrRes = await fetch(`${baseUrl}/api/oauth/youtube/callback?error=${encodeURIComponent("<script>alert(1)</script>")}`);
    assert.equal(cbErrRes.status, 400);
    const cbErrHtml = await cbErrRes.text();
    assert.doesNotMatch(cbErrHtml, /<script>/);
    assert.match(cbErrHtml, /&lt;script&gt;/);

    // 4. Protected routes return 401 without Bearer token
    for (const protectedPath of [
      "/api/providers/status",
      "/api/sakib/status",
      "/api/jobs",
      "/api/youtube/channel",
      "/api/community/publish",
    ]) {
      const r = await fetch(`${baseUrl}${protectedPath}`);
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${protectedPath}`);
      const body = await r.json();
      assert.equal(body.errorCode, "FIREBASE_AUTH_REQUIRED");
    }

    const authHeaders = {
      Authorization: "Bearer valid-test-token",
      "Content-Type": "application/json",
    };

    // 5. Non-SAKIB existing MYRAA route falls straight through untouched
    const myraaRes = await fetch(`${baseUrl}/api/myraa/existing-route`, { headers: authHeaders });
    assert.equal(myraaRes.status, 200);
    const myraaBody = await myraaRes.json();
    assert.deepEqual(myraaBody, { ok: true, source: "myraa-existing", uid: "owner_test_uid" });

    // 6. GET /api/providers/status returns real missing env diagnostics
    const provRes = await fetch(`${baseUrl}/api/providers/status`, { headers: authHeaders });
    assert.equal(provRes.status, 200);
    const prov = await provRes.json();
    assert.equal(prov.communityPublishSupported, false);
    assert.equal(prov.oauthConfigured, false);
    assert.ok(Array.isArray(prov.oauthMissingEnv) && prov.oauthMissingEnv.length > 0);
    assert.ok(Array.isArray(prov.videoProviderMissingEnv) && prov.videoProviderMissingEnv.length > 0);
    assert.ok(Array.isArray(prov.voiceProviderMissingEnv) && prov.voiceProviderMissingEnv.length > 0);

    // 7. POST /api/oauth/youtube/start fails honestly with 503 when OAuth env missing
    const oauthStartRes = await fetch(`${baseUrl}/api/oauth/youtube/start`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(oauthStartRes.status, 503);
    const oauthStartBody = await oauthStartRes.json();
    assert.ok(Array.isArray(oauthStartBody.missingEnv) && oauthStartBody.missingEnv.includes("GOOGLE_OAUTH_CLIENT_ID"));

    // 8. POST /api/videos/render returns 503 PROVIDER_NOT_CONFIGURED with exact missingEnv
    const renderRes = await fetch(`${baseUrl}/api/videos/render`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        videoId: "vid_123",
        title: "Test Render",
        format: "Short",
        language: "Bengali",
        includeVoiceover: true,
      }),
    });
    assert.equal(renderRes.status, 503);
    const renderBody = await renderRes.json();
    assert.equal(renderBody.queued, false);
    assert.equal(renderBody.code, "PROVIDER_NOT_CONFIGURED");
    assert.ok(renderBody.missingEnv.includes("VIDEO_PROVIDER_API_KEY"));
    assert.ok(renderBody.missingEnv.includes("FIREBASE_STORAGE_BUCKET"));

    // 9. POST /api/youtube/comments/reply enforces owner approval (403)
    const replyRes = await fetch(`${baseUrl}/api/youtube/comments/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        parentCommentId: "UgxTestComment123",
        replyText: "Thanks for watching!",
        ownerApproved: false,
      }),
    });
    assert.equal(replyRes.status, 403);
    const replyBody = await replyRes.json();
    assert.equal(replyBody.code, "APPROVAL_REQUIRED");

    // 10. Input validation rejects malformed payloads cleanly (400)
    const badUpload = await fetch(`${baseUrl}/api/videos/upload`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ videoId: "" }),
    });
    assert.equal(badUpload.status, 400);

    const badScript = await fetch(`${baseUrl}/api/scripts/save`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "" }),
    });
    assert.equal(badScript.status, 400);

    const badJson = await fetch(`${baseUrl}/api/scripts/save`, {
      method: "POST",
      headers: authHeaders,
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    // 11. POST /api/thumbnails/register fails honestly with 503 without FIREBASE_STORAGE_BUCKET
    const thumbRes = await fetch(`${baseUrl}/api/thumbnails/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "High-contrast tech thumbnail",
        aspectRatio: "16:9",
        style: "Neon",
      }),
    });
    assert.equal(thumbRes.status, 503);
    const thumbBody = await thumbRes.json();
    assert.equal(thumbBody.code, "PROVIDER_NOT_CONFIGURED");

    // 12. POST /api/community/publish returns honest 501 unsupported
    const commRes = await fetch(`${baseUrl}/api/community/publish`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ postType: "Text", content: "Hello YouTube!" }),
    });
    assert.equal(commRes.status, 501);
    const commBody = await commRes.json();
    assert.equal(commBody.published, false);
    assert.equal(commBody.code, "YOUTUBE_COMMUNITY_API_UNSUPPORTED");

    // 13. Unsupported HTTP method on a SAKIB route returns 405
    const methodRes = await fetch(`${baseUrl}/api/sakib/status`, {
      method: "PATCH",
      headers: authHeaders,
    });
    assert.equal(methodRes.status, 405);
  });
});
