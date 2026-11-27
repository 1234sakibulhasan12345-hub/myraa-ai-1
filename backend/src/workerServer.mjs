import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AuthError, createFirebaseAuthVerifier } from "./auth.mjs";
import { BuildValidationError } from "./buildSecurity.mjs";
import { BuildWorkerUnavailableError, createBuildQueueManager } from "./buildWorker.mjs";
import { createCorsHandler } from "./cors.mjs";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let received = 0;
  for await (const chunk of req) {
    received += chunk.length;
    if (received > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request payload exceeds 8 MB limit."), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Malformed JSON request body."), { statusCode: 400 });
  }
}

export function createMyraaWorkerServer(options = {}) {
  const verifyAuth = options.verifyAuth || createFirebaseAuthVerifier(options);
  const buildManager = options.buildManager || createBuildQueueManager(options);
  const corsHandler = options.corsHandler || createCorsHandler(options);

  return http.createServer(async (req, res) => {
    const corsResult = corsHandler.handle(req, res);
    if (corsResult.isPreflight) {
      if (!corsResult.originPresent) {
        res.writeHead(204);
        res.end();
      }
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/health") {
        const caps = buildManager.getCapabilities();
        return sendJson(res, 200, {
          status: "ok",
          service: "myraa-apk-build-worker",
          role: "docker-apk-build-worker",
          apkBuildReady: caps.apkBuildReady,
          androidSdkFound: caps.androidSdkFound,
          sdkRoot: caps.sdkRoot,
          androidHome: caps.androidHome,
          androidSdkRoot: caps.androidSdkRoot,
          platformsFound: caps.platformsFound,
          installedPlatforms: caps.installedPlatforms,
          buildToolsFound: caps.buildToolsFound,
          installedBuildTools: caps.installedBuildTools,
          gradleAvailable: caps.gradleAvailable,
          javaAvailable: caps.javaAvailable,
          apksignerFound: caps.apksignerFound,
          missingTools: caps.missingTools,
          appCheckAutoRegistrarConfigured: false,
          corsAllowlistCount: corsHandler.allowedOrigins.size,
          timestampEpochMs: Date.now()
        });
      }

      // All /v1/* endpoints require verified Firebase ID token (and App Check when REQUIRE_APP_CHECK=true).
      const authUser = await verifyAuth(req.headers);

      if (req.method === "GET" && pathname === "/v1/builds/capabilities") {
        const caps = buildManager.getCapabilities();
        return sendJson(res, 200, {
          ...caps,
          workerMode: "DEDICATED_DOCKER_WORKER",
          executionTarget: "docker-worker",
          workerReachable: true
        });
      }

      if (req.method === "GET" && pathname === "/v1/builds") {
        const projectId = url.searchParams.get("projectId") || "";
        return sendJson(res, 200, {
          jobs: buildManager.listJobsForUser(authUser.uid, projectId)
        });
      }

      if (req.method === "POST" && pathname === "/v1/builds") {
        const body = await readJsonBody(req);
        const job = await buildManager.enqueueBuild({
          userId: authUser.uid,
          projectId: String(body.projectId || "default"),
          buildType: body.buildType || "DEBUG",
          appName: body.appName,
          packageName: body.packageName,
          versionName: body.versionName || "1.0.0",
          versionCode: body.versionCode || 1,
          runUnitTests: Boolean(body.runUnitTests),
          files: body.files
        });
        return sendJson(res, 202, job);
      }

      const buildMatch = pathname.match(/^\/v1\/builds\/([A-Za-z0-9_\-]+)$/);
      if (req.method === "GET" && buildMatch) {
        const job = buildManager.getJob(buildMatch[1]);
        if (!job) {
          return sendJson(res, 404, { error: "Build job not found." });
        }
        if (job.userId !== authUser.uid) {
          return sendJson(res, 403, { error: "Forbidden: build job belongs to another user." });
        }
        return sendJson(res, 200, job);
      }

      const artifactMatch = pathname.match(/^\/v1\/artifacts\/([A-Za-z0-9_\-]+)\/apk$/);
      if (req.method === "GET" && artifactMatch) {
        const artifact = buildManager.getArtifactForDownload(artifactMatch[1]);
        if (!artifact) {
          return sendJson(res, 404, { error: "Verified APK artifact not found or build incomplete." });
        }
        if (artifact.userId !== authUser.uid) {
          return sendJson(res, 403, { error: "Forbidden: APK artifact belongs to another user." });
        }
        if (Date.now() > artifact.expiresAtEpochMs) {
          return sendJson(res, 410, { error: "APK artifact download window expired." });
        }
        const stat = await fsPromises.stat(artifact.storedPath).catch(() => null);
        if (!stat || stat.size <= 0) {
          return sendJson(res, 410, { error: "APK binary no longer exists on build worker." });
        }

        res.writeHead(200, {
          "content-type": "application/vnd.android.package-archive",
          "content-length": stat.size,
          "content-disposition": `attachment; filename="${artifact.fileName}"`,
          "x-artifact-sha256": artifact.sha256
        });
        fs.createReadStream(artifact.storedPath).pipe(res);
        return;
      }

      return sendJson(res, 404, { error: "Endpoint not found on MYRAA APK Build Worker." });
    } catch (err) {
      if (err instanceof AuthError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode || "FIREBASE_AUTH_REQUIRED"
        });
      }
      if (err instanceof BuildValidationError) {
        return sendJson(res, 400, { error: err.message });
      }
      if (err instanceof BuildWorkerUnavailableError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode,
          errorCategory: err.errorCategory,
          ...(err.capabilities ? { capabilities: err.capabilities } : {})
        });
      }
      const status = err?.statusCode || 500;
      return sendJson(res, status, { error: err?.message || "Internal build worker error." });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 8080);
  const server = createMyraaWorkerServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`MYRAA APK Build Worker listening on :${port}`);
  });
}
