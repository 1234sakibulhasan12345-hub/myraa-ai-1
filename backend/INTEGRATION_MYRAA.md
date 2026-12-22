# Integrating SAKIB AI into `myraa-super-brain-backend` (Existing Render Server)

Do **NOT** create a second backend web service or replace `https://myraa-super-brain-backend.onrender.com`.
All SAKIB AI backend code in `backend/src/` is packaged as a drop-in additive module to copy directly into your existing `myraa-super-brain-backend` repository. Because `myraa-super-brain-backend` uses **native Node.js `http.createServer()`** (ESM `server.mjs`, **NOT** Express `app.use()`), use `src/sakibHttpHandler.ts` + `src/sakibHttpBridge.mjs`.

## 1. Live Inspection Findings (`2026-12-20`)
- **`GET /health` -> HTTP 200**:
  ```json
  {
    "status": "ok",
    "service": "myraa-super-brain-backend",
    "appCheckAutoRegistrarConfigured": true,
    "buildWorkerConfigured": true,
    "corsAllowlistCount": 1,
    "timestampEpochMs": 1797753435975
  }
  ```
- **Global Firebase Auth Middleware**: Every other path probed (including `/`, `/api/health`, `/api/oauth/youtube/callback`, `/oauth/youtube/callback`, `/api/youtube/channel`, `/api/jobs`, `/api/community/publish`, and `/api/nonexistent-probe-xyz`) returned:
  `HTTP 401 {"error":"Missing Bearer Firebase ID token.","errorCode":"FIREBASE_AUTH_REQUIRED"}`
- **Critical Finding for OAuth Callback**: Because Google's OAuth redirect callback does **not** send an `Authorization: Bearer` header, `/api/oauth/youtube/callback` **must be mounted BEFORE the global auth middleware** (right next to `/health`).

## 2. Files to Copy into Your Existing `myraa-super-brain-backend` Repo
Copy these files into `src/sakib/` (or `src/`) of your existing Render repo:
- `src/crypto.ts` (AES-256-GCM token encryption + HMAC-signed OAuth `state`)
- `src/firebase.ts` (reuses `admin.apps[0]` if already initialized; targets named DB `ai-studio-android-sakibai-d3565548-81fc-46a3-b86d-2f25d3525377`)
- `src/oauth.ts` (Google OAuth 2.0 auth-code flow, encrypted `server_oauth_tokens/{uid}`, auto-refresh, live YouTube Data API v3 + 28d Analytics + top videos, resumable `videos.insert` upload + `publishAt` scheduling + custom thumbnail attachment, revoke/disconnect)
- `src/queue.ts` (BullMQ + Redis persistent queue with dedupe `jobId`, queue counts, owner-scoped retry/remove, exponential backoff)
- `src/ffmpeg.ts` (parameterized `execFile` FFmpeg renderer + `ffprobe` stream validation + path confinement)
- `src/subtitles.ts` (UTF-8 Bengali/English SRT subtitle builder & script scene plan parser)
- `src/providers/errors.ts` (`ProviderNotConfiguredError`, `NonRetryableJobError`, SSRF HTTPS validator, path-confined downloader)
- `src/providers/videoProvider.ts` (REST video-generation adapter: async polling & sync binary)
- `src/providers/voiceProvider.ts` (voice-generation adapter: ElevenLabs multilingual v2, OpenAI-compatible TTS, generic HTTPS TTS)
- `src/pipeline.ts` (end-to-end production pipeline: script -> scenes -> video -> voice -> SRT -> FFmpeg -> `ffprobe` -> Cloud Storage)
- `src/sakibHttpHandler.ts` (pure Node.js `http.createServer()` dispatcher — **zero Express `app.use()` dependency**)
- `src/sakibHttpBridge.mjs` (native ESM bridge using `createRequire` so ESM `server.mjs` imports compiled CommonJS cleanly — adjust `require("../dist/sakibHttpHandler.js")` to match your repo's `outDir`)
- `src/sakibRouter.ts` (legacy Express router kept only for backwards compatibility; **do not use** in `server.mjs`)
- `src/worker.ts` (persistent worker entry point — run as a Render Background Worker sharing the **same repo**)
- `tests/integration.test.mjs` (unit, SSRF, simulated adapter/Express, real FFmpeg/ffprobe, and worker fail-fast tests)
- `tests/http-dispatcher.test.mjs` (real Node.js `http.createServer()` + ESM bridge dispatcher tests)

## 3. Missing npm Dependencies to Add (Merge into Existing `package.json`)
```bash
npm install bullmq ioredis googleapis zod
```
*(Skip `express`, `cors`, `helmet`, `dotenv`, `firebase-admin`, `express-rate-limit` if already installed in `myraa-super-brain-backend`.)*

## 4. Exact Mount Snippet for Existing `server.mjs` (`http.createServer()`, NO Express)
Keep all existing MYRAA routes, AI providers, API key vault, App Check, APK build system, CORS preflight (`OPTIONS`), and `verifyAuth(req)` completely untouched:

```js
import {
  getSakibHealthMetadata,
  handleSakibPublicRequest,
  handleSakibProtectedRequest,
} from "./sakib/sakibHttpBridge.mjs";

// Inside your existing http.createServer(async (req, res) => { ... }):
const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

// 1. Extend existing GET /health (keep ALL existing MYRAA fields intact!)
if (req.method === "GET" && url.pathname === "/health") {
  const sakib = await getSakibHealthMetadata();
  // merge `...sakib` into your existing /health JSON payload
  return sendJson(res, 200, {
    ...existingMyraaHealthPayload,
    ...sakib,
  });
}

// 2. Handle public YouTube OAuth callback BEFORE verifyAuth(req)!
if (await handleSakibPublicRequest(req, res, url)) {
  return;
}

// ... keep existing OPTIONS preflight, App Check, and verifyAuth(req) here ...
// const authUser = await verifyAuth(req); // must return { uid, email? }

// 3. Handle protected SAKIB AI routes AFTER verifyAuth(req) (scoped strictly to authUser.uid)
// Returns false for non-SAKIB paths so all existing MYRAA routes fall through untouched.
if (await handleSakibProtectedRequest(req, res, url, authUser, { applyCorsHeaders })) {
  return;
}

// ... all existing MYRAA routes continue below unchanged ...
```

## 5. Required Render Environment Variables
Add these to your existing `myraa-super-brain-backend` Render service (Environment tab):
- `FIREBASE_PROJECT_ID=sgtopup-37092`
- `FIRESTORE_DATABASE_ID=ai-studio-android-sakibai-d3565548-81fc-46a3-b86d-2f25d3525377`
- `FIREBASE_SERVICE_ACCOUNT_JSON=<raw or base64 service account JSON>` *(optional if already initialized by `myraa-super-brain-backend`)*
- `FIREBASE_STORAGE_BUCKET=<your-storage-bucket>.appspot.com` (for persistent PNG thumbnail storage)
- `GOOGLE_OAUTH_CLIENT_ID=<Web OAuth Client ID>`
- `GOOGLE_OAUTH_CLIENT_SECRET=<Web OAuth Client Secret>`
- `GOOGLE_OAUTH_REDIRECT_URI=https://myraa-super-brain-backend.onrender.com/api/oauth/youtube/callback`
- `TOKEN_ENCRYPTION_KEY=<64-char hex from: openssl rand -hex 32>`
- `REDIS_URL=<Render Key Value / Redis Internal URL>`
- `DEFAULT_TIMEZONE=Asia/Dhaka`
- `APP_DEEP_LINK_REDIRECT=sakibai://oauth/youtube`
- Optional media keys: `VIDEO_PROVIDER_API_KEY`, `VOICE_PROVIDER_API_KEY`

## 6. Why a Companion Render Background Worker (Same Repo) Is Recommended
Render Web Services handle HTTP requests and may sleep or restart on deployments/free plans. For reliable 24/7 `Asia/Dhaka` cron scheduling, FFmpeg rendering, and retries without blocking HTTP requests, add a **Background Worker** in Render pointing to the **exact same `myraa-super-brain-backend` GitHub repo & branch**, with Start Command:
```bash
node dist/sakib/worker.js
```
See `backend/render.worker.example.yaml` for the exact Blueprint config sharing the same `REDIS_URL` (Render Key Value).

## 7. Google Cloud Console OAuth Setup
Add this exact **Authorized redirect URI** to your Web Application OAuth client:
```
https://myraa-super-brain-backend.onrender.com/api/oauth/youtube/callback
```
Enable: **YouTube Data API v3** and **YouTube Analytics API**.

## 8. Post-Deploy Smoke Test
```bash
curl -s https://myraa-super-brain-backend.onrender.com/health
# Expect: "service":"myraa-super-brain-backend", "sakibModuleInstalled":true, "oauthConfigured":true, "redisConnected":true
```
