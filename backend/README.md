# SAKIB AI — Persistent 24/7 Backend Worker

Node.js + TypeScript + Express + BullMQ + Redis + FFmpeg + Google OAuth 2.0 + Firebase Admin SDK.

## What this backend handles
1. **Real Google OAuth 2.0 for YouTube** (`POST /api/oauth/youtube/start`, `GET /api/oauth/youtube/callback`, `GET /api/youtube/channel`, `POST /api/oauth/youtube/disconnect`).
   - Authorization code flow with HMAC-signed `state` bound to the verified Firebase UID.
   - Access & refresh tokens encrypted at rest using **AES-256-GCM** inside Firestore's server-only `server_oauth_tokens/{uid}` collection (strictly denied from direct client SDK reads/writes).
   - Automatic refresh when access tokens expire.
2. **YouTube Data API v3 & YouTube Analytics API v2**
   - Live channel name, profile avatar, subscriber count, total views, upload count, and 28-day analytics when authorized.
   - Live BD trending chart (`GET /api/youtube/trends?region=BD`).
3. **Persistent 24/7 BullMQ + Redis Queue**
   - `POST /api/jobs/enqueue`, `GET /api/jobs`, `POST /api/control/pause`, `POST /api/control/emergency-stop`.
   - Survives restarts using Redis AOF persistence and exponential backoff retries.
   - Timezone-aware scheduling (`Asia/Dhaka` default).
4. **FFmpeg Rendering Pipeline** (`src/ffmpeg.ts`)
   - Parameterized `execFile` execution with strict path confinement, narration + ducked music mixing, and subtitle burn-in.
5. **Honest Community Posting Gate** (`POST /api/community/publish`)
   - Returns HTTP `501 YOUTUBE_COMMUNITY_API_UNSUPPORTED` because YouTube Data API v3 does not expose public Community Tab write endpoints. Never simulates success or uses browser automation.

## Required Setup
1. Copy `.env.example` to `.env` and fill in:
   - `TOKEN_ENCRYPTION_KEY` (`openssl rand -hex 32`)
   - `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`
   - `GOOGLE_APPLICATION_CREDENTIALS` pointing to your Firebase Admin service account JSON
   - `REDIS_URL` (local Redis or managed Upstash/Memorystore)
   - `FIREBASE_STORAGE_BUCKET` (for rendered MP4s & exported 1280×720 thumbnails)
   - Optional `VIDEO_PROVIDER_API_KEY` / `VOICE_PROVIDER_API_KEY`
2. Enable **YouTube Data API v3** and **YouTube Analytics API** in Google Cloud Console.
3. Add the exact callback URL (`https://<your-domain>/api/oauth/youtube/callback`) to your OAuth 2.0 Web Client's **Authorized redirect URIs**.
4. Required scopes:
   - `https://www.googleapis.com/auth/youtube.readonly`
   - `https://www.googleapis.com/auth/youtube.upload`
   - `https://www.googleapis.com/auth/youtube`
   - `https://www.googleapis.com/auth/yt-analytics.readonly`

## Local / Docker Launch
```bash
docker compose up --build -d
curl http://localhost:8080/health
```

## Connecting the Android App
Open **SAKIB AI -> API Connections** or **24/7 Automation** and enter your deployed HTTPS backend base URL (e.g. `https://sakib-backend.your-domain.com`). The Android app authenticates every call with the signed-in user's Firebase ID token.
