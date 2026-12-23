import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AppCheckRegistrarError,
  createAppCheckRegistrar
} from "./appCheckRegistrar.mjs";
import { createAiProviderRouter, PROVIDER_CONFIGS, ProviderCallError } from "./aiProviders.mjs";
import { AuthError, createFirebaseAuthVerifier } from "./auth.mjs";
import { BuildValidationError } from "./buildSecurity.mjs";
import { BuildWorkerUnavailableError, createBuildQueueManager } from "./buildWorker.mjs";
import { createCorsHandler } from "./cors.mjs";
import { VaultError } from "./providerKeyVault.mjs";
import { createRemoteBuildWorkerClient, RemoteWorkerRequestError } from "./remoteBuildWorker.mjs";
import { MyraaAppProjectStore, StudioStoreError } from "./appBuilder/MyraaAppProjectStore.mjs";
import { MyraaAppGenerationTeam, sanitizeAiError } from "./appBuilder/MyraaAppGenerationTeam.mjs";
import { MyraaAutoBuildRepair } from "./appBuilder/MyraaAutoBuildRepair.mjs";
import { MyraaProjectIntegrationEngine } from "./appBuilder/MyraaProjectIntegrationEngine.mjs";
import { buildProjectZipArchive } from "./appBuilder/MyraaZipExporter.mjs";
import { MyraaMasterOrchestrator } from "./superBrain/MyraaMasterOrchestrator.mjs";
import {
  getSakibHealthMetadata as defaultGetSakibHealthMetadata,
  handleSakibProtectedRequest as defaultHandleSakibProtectedRequest,
  handleSakibPublicRequest as defaultHandleSakibPublicRequest,
  isSakibProtectedPath as defaultIsSakibProtectedPath
} from "./sakibHttpBridge.mjs";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const TIKTOK_VERIFICATION_PATH =
  "/api/social/oauth/callback/tiktok/tiktokRbXPDc5lN2ukye4D4J0J4RWhstnpeJUd.txt";

const TIKTOK_VERIFICATION_BODY = Buffer.from(
  "tiktok-developers-site-verification=RbXPDc5lN2ukye4D4J0J4RWhstnpeJUd",
  "utf8"
);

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

export function createMyraaBackendServer(options = {}) {
  const verifyAuth = options.verifyAuth || createFirebaseAuthVerifier(options);
  const myraaProjectId = options.firebaseProjectId || process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0645829429";
  const sakibProjectId = (options.sakibFirebaseProjectId ?? process.env.SAKIB_FIREBASE_PROJECT_ID ?? "").trim();
  const verifySakibAuth =
    options.verifySakibAuth ||
    (sakibProjectId && sakibProjectId !== myraaProjectId
      ? createFirebaseAuthVerifier({
          ...options,
          firebaseProjectId: sakibProjectId,
          requireAppCheck: process.env.SAKIB_REQUIRE_APP_CHECK === "true"
        })
      : verifyAuth);
  const requireSakibAppCheck =
    options.sakibRequireAppCheck ?? process.env.SAKIB_REQUIRE_APP_CHECK === "true";
  const sakibHandlers = {
    getSakibHealthMetadata: options.sakib?.getSakibHealthMetadata || defaultGetSakibHealthMetadata,
    isSakibProtectedPath: options.sakib?.isSakibProtectedPath || defaultIsSakibProtectedPath,
    handleSakibPublicRequest: options.sakib?.handleSakibPublicRequest || defaultHandleSakibPublicRequest,
    handleSakibProtectedRequest: options.sakib?.handleSakibProtectedRequest || defaultHandleSakibProtectedRequest
  };
  const aiRouter = options.aiRouter || createAiProviderRouter(options);
  const buildManager = options.buildManager || createBuildQueueManager(options);
  const remoteWorker = options.remoteWorker || createRemoteBuildWorkerClient(options);
  const appCheckRegistrar = options.appCheckRegistrar || createAppCheckRegistrar(options);
  const corsHandler = options.corsHandler || createCorsHandler(options);
  const masterOrchestrator =
    options.masterOrchestrator || new MyraaMasterOrchestrator({ aiRouter, ...options.superBrainOptions });
  const studioStore = options.studioStore || new MyraaAppProjectStore(options);
  const integrationEngine = options.integrationEngine || new MyraaProjectIntegrationEngine();
  const appGenTeam =
    options.appGenTeam ||
    new MyraaAppGenerationTeam({
      masterOrchestrator,
      projectStore: studioStore,
      integrationEngine
    });
  const autoBuildRepair =
    options.autoBuildRepair ||
    new MyraaAutoBuildRepair({
      masterOrchestrator,
      projectStore: studioStore,
      buildManager,
      integrationEngine
    });

  const shouldUseRemoteWorker = (req) =>
    remoteWorker.isConfigured() && String(req.headers["x-myraa-worker-hop"] || "") !== "1";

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
        const sakibHealth = await sakibHandlers.getSakibHealthMetadata();
        return sendJson(res, 200, {
          status: "ok",
          service: "myraa-super-brain-backend",
          appCheckAutoRegistrarConfigured: appCheckRegistrar.getStatus().configured,
          buildWorkerConfigured: remoteWorker.isConfigured(),
          corsAllowlistCount: corsHandler.allowedOrigins.size,
          timestampEpochMs: Date.now(),
          ...sakibHealth
        });
      }

      // Public SAKIB AI YouTube OAuth callback MUST run BEFORE Firebase Auth verification.
      if (await sakibHandlers.handleSakibPublicRequest(req, res, url)) {
        return;
      }

      // Protected SAKIB AI YouTube automation endpoints use verified Firebase Auth UID.
      if (sakibHandlers.isSakibProtectedPath(pathname)) {
        const sakibAuthUser = await verifySakibAuth(req.headers, {
          skipAppCheck: !requireSakibAppCheck
        });
        await sakibHandlers.handleSakibProtectedRequest(req, res, url, sakibAuthUser);
        return;
      }

      // All /v1/* endpoints require verified Firebase ID token.
      // App Check bootstrap endpoints skip the App Check header so unregistered devices can auto-register.
      const isAppCheckBootstrapRoute =
        pathname === "/v1/appcheck/debug-tokens/register" ||
        pathname === "/v1/appcheck/registrar/status";
      const authUser = await verifyAuth(req.headers, { skipAppCheck: isAppCheckBootstrapRoute });

      if (req.method === "GET" && pathname === "/v1/appcheck/registrar/status") {
        return sendJson(res, 200, appCheckRegistrar.getStatus());
      }

      if (req.method === "POST" && pathname === "/v1/appcheck/debug-tokens/register") {
        const body = await readJsonBody(req);
        const result = await appCheckRegistrar.registerDebugToken({
          authUser,
          debugToken: body.debugToken,
          deviceModel: body.deviceModel,
          packageName: body.packageName,
          appId: body.appId
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "GET" && pathname === "/v1/providers/status") {
        const probeLive = url.searchParams.get("probe") === "true";
        const freeOnly = url.searchParams.get("freeOnly") === "true";
        const providers = await aiRouter.getProviderStatuses({
          liveProbe: probeLive,
          userId: authUser.uid,
          freeOnly
        });
        if (probeLive) {
          for (const st of providers) {
            if (st.keyConfigured || st.statusCode === "INVALID_API_KEY") {
              masterOrchestrator.healthMonitor.recordProbeResult(st.providerId, st);
            }
          }
        }
        return sendJson(res, 200, { providers });
      }

      if (req.method === "GET" && pathname === "/v1/providers/keys") {
        const statuses = await aiRouter.getProviderStatuses({
          liveProbe: false,
          userId: authUser.uid,
          freeOnly: true
        });
        return sendJson(res, 200, {
          vaultStatus: aiRouter.keyVault.getDiagnostics(),
          providers: statuses.map((p) => ({
            providerId: p.providerId,
            displayName: p.displayName,
            keyConfigured: p.keyConfigured,
            keySource: p.keySource,
            maskedKeyHint: p.maskedKeyHint,
            requiresAccountId: p.requiresAccountId,
            hasAccountId: p.hasAccountId,
            statusCode: p.statusCode,
            errorCategory: p.errorCategory || "NONE"
          }))
        });
      }

      if (req.method === "POST" && pathname === "/v1/providers/keys") {
        const body = await readJsonBody(req);
        const providerId = String(body.providerId || "").trim();
        const accountId = String(body.accountId || "").trim();
        if (!providerId) {
          return sendJson(res, 400, { error: "providerId is required.", errorCode: "INVALID_PROVIDER" });
        }
        const cfg = PROVIDER_CONFIGS[providerId];
        if (!cfg) {
          return sendJson(res, 400, { error: `Unknown provider '${providerId}'.`, errorCode: "UNKNOWN_PROVIDER" });
        }

        let existingCreds = null;
        try {
          existingCreds = aiRouter.keyVault.getProviderCredentials(authUser.uid, providerId);
        } catch {
          existingCreds = null;
        }

        // Probe the candidate key BEFORE mutating the vault so existing valid keys
        // are never deleted or overwritten if the candidate key fails validation.
        const verifiedStatus = await aiRouter.probeCandidateCredentials(providerId, {
          apiKey: body.apiKey,
          accountId
        });

        const shouldRejectWithoutSaving =
          verifiedStatus.statusCode === "INVALID_API_KEY" ||
          verifiedStatus.statusCode === "CONFIGURATION_ERROR";

        if (shouldRejectWithoutSaving) {
          return sendJson(res, 200, {
            saved: false,
            verified: false,
            preservedExistingKey: Boolean(existingCreds),
            provider: {
              ...verifiedStatus,
              keyConfigured: Boolean(existingCreds),
              keySource: existingCreds ? "USER_VAULT" : "NONE",
              maskedKeyHint: existingCreds ? existingCreds.maskedHint : ""
            }
          });
        }

        const storedMeta = aiRouter.keyVault.setProviderCredentials(authUser.uid, providerId, {
          apiKey: body.apiKey,
          accountId,
          envKey: cfg.envKey
        });
        masterOrchestrator.healthMonitor.recordProbeResult(providerId, verifiedStatus);
        return sendJson(res, 200, {
          saved: true,
          verified: Boolean(verifiedStatus.connected),
          provider: {
            ...verifiedStatus,
            keyConfigured: true,
            keySource: "USER_VAULT",
            maskedKeyHint: storedMeta.maskedHint
          }
        });
      }

      const keyDeleteMatch = pathname.match(/^\/v1\/providers\/keys\/([a-z0-9_]{2,48})$/);
      if (req.method === "DELETE" && keyDeleteMatch) {
        const providerId = keyDeleteMatch[1];
        aiRouter.keyVault.deleteProviderCredentials(authUser.uid, providerId);
        const updatedStatus = await aiRouter.probeSingleProvider(providerId, {
          liveProbe: false,
          userId: authUser.uid
        });
        masterOrchestrator.healthMonitor.recordProbeResult(providerId, updatedStatus);
        return sendJson(res, 200, { deleted: true, provider: updatedStatus });
      }

      // === MYRAA AI SUPER BRAIN ROUTES ===
      if (req.method === "GET" && pathname === "/v1/brain/registry") {
        const includePaid = url.searchParams.get("includePaid") !== "false";
        return sendJson(
          res,
          200,
          masterOrchestrator.getRegistrySnapshot({
            userId: authUser.uid,
            includePaid
          })
        );
      }

      if (
        (req.method === "GET" || req.method === "POST") &&
        pathname === "/v1/brain/diagnostics"
      ) {
        const runLiveProbes = url.searchParams.get("probe") === "true" || req.method === "POST";
        const registrarSnap = appCheckRegistrar.getStatus();
        const vaultStats = aiRouter.keyVault.getDiagnostics();
        const report = await masterOrchestrator.getDiagnosticsSnapshot({
          userId: authUser.uid,
          runLiveProbes,
          authVerifierStatus: {
            status: "WORKING",
            detail: `Firebase ID token verification active for user ${authUser.uid}.`
          },
          appCheckStatus: {
            status: registrarSnap.configured ? "WORKING" : "CONFIGURED",
            detail: registrarSnap.configured
              ? `App Check Auto-Registrar active (${registrarSnap.credentialMode}).`
              : "App Check active on client; backend auto-registrar waiting on service account."
          },
          vaultStats
        });
        return sendJson(res, 200, report);
      }

      if (req.method === "POST" && pathname === "/v1/brain/orchestrate") {
        const body = await readJsonBody(req);
        const result = await masterOrchestrator.orchestrate({
          userId: authUser.uid,
          prompt: String(body.prompt || ""),
          systemPrompt: body.systemPrompt || "",
          history: Array.isArray(body.history) ? body.history : [],
          mode: body.mode || "AUTO",
          routingPolicy: body.routingPolicy || "AUTO_BALANCED",
          preferredProviderId: body.preferredProviderId || "",
          preferredModelId: body.preferredModelId || "",
          allowPaidExplicit: Boolean(body.allowPaidExplicit),
          allowFallback: body.allowFallback !== false,
          hasImage: Boolean(body.hasImage),
          hasDocument: Boolean(body.hasDocument),
          language: body.language || "AUTO",
          jsonMode: Boolean(body.jsonMode)
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "POST" && pathname === "/v1/brain/stream") {
        const body = await readJsonBody(req);
        const cleanPrompt = String(body.prompt || "").trim();
        if (!cleanPrompt) {
          return sendJson(res, 400, {
            error: "Prompt is required.",
            errorCode: "INVALID_REQUEST",
            errorCategory: "CONFIGURATION_ERROR"
          });
        }

        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        let latestActivity = null;
        try {
          const result = await masterOrchestrator.orchestrate({
            userId: authUser.uid,
            prompt: cleanPrompt,
            systemPrompt: body.systemPrompt || "",
            history: Array.isArray(body.history) ? body.history : [],
            mode: body.mode || "AUTO",
            routingPolicy: body.routingPolicy || "AUTO_BALANCED",
            preferredProviderId: body.preferredProviderId || "",
            preferredModelId: body.preferredModelId || "",
            allowPaidExplicit: Boolean(body.allowPaidExplicit),
            allowFallback: body.allowFallback !== false,
            hasImage: Boolean(body.hasImage),
            hasDocument: Boolean(body.hasDocument),
            language: body.language || "AUTO",
            jsonMode: false,
            parentSignal: abortController.signal,
            onPhase: (phaseEvent) => {
              latestActivity = phaseEvent.activity;
              if (!res.writableEnded && !abortController.signal.aborted) {
                res.write(`data: ${JSON.stringify({ phase: phaseEvent })}\n\n`);
              }
            }
          });

          if (!res.writableEnded && !abortController.signal.aborted) {
            const chunks = result.text.match(/.{1,120}/gs) || [result.text];
            for (const piece of chunks) {
              res.write(`data: ${JSON.stringify({ delta: piece })}\n\n`);
            }
            res.write(
              `data: ${JSON.stringify({
                done: true,
                providerId: result.providerId,
                modelId: result.modelId,
                promptTokens: result.promptTokens,
                completionTokens: result.completionTokens,
                latencyMs: result.latencyMs,
                fallbackUsed: Boolean(result.fallbackUsed),
                fallbackFromProviderId: result.fallbackFromProviderId || null,
                activity: result.activity
              })}\n\n`
            );
          }
        } catch (err) {
          if (!res.writableEnded && !abortController.signal.aborted) {
            const errPayload = {
              error: err?.message || "Super Brain orchestration failed.",
              errorCode: err?.errorCode || "PROVIDER_ERROR",
              errorCategory: err?.errorCategory || "PROVIDER_UNAVAILABLE",
              httpStatus: err?.statusCode || 502,
              activity: latestActivity
            };
            res.write(`data: ${JSON.stringify(errPayload)}\n\n`);
          }
        } finally {
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      if (req.method === "POST" && (pathname === "/v1/ai/plan" || pathname === "/v1/ai/generate")) {
        const body = await readJsonBody(req);
        const result = await aiRouter.generateText({
          providerId: body.providerId,
          modelId: body.modelId,
          systemPrompt: body.systemPrompt,
          prompt: String(body.prompt || ""),
          history: Array.isArray(body.history) ? body.history : [],
          jsonMode: pathname === "/v1/ai/plan" || Boolean(body.jsonMode),
          userId: authUser.uid,
          allowFallback: Boolean(body.allowFallback)
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "POST" && pathname === "/v1/ai/stream") {
        const body = await readJsonBody(req);
        const result = await aiRouter.generateText({
          providerId: body.providerId,
          modelId: body.modelId,
          systemPrompt: body.systemPrompt,
          prompt: String(body.prompt || ""),
          history: Array.isArray(body.history) ? body.history : [],
          jsonMode: false,
          userId: authUser.uid,
          allowFallback: Boolean(body.allowFallback)
        });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        const chunks = result.text.match(/.{1,120}/gs) || [result.text];
        for (const piece of chunks) {
          res.write(`data: ${JSON.stringify({ delta: piece })}\n\n`);
        }
        res.write(
          `data: ${JSON.stringify({
            done: true,
            providerId: result.providerId,
            modelId: result.modelId,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
            latencyMs: result.latencyMs,
            fallbackUsed: Boolean(result.fallbackUsed),
            fallbackFromProviderId: result.fallbackFromProviderId || null
          })}\n\n`
        );
        return res.end();
      }

      if (req.method === "GET" && pathname === "/v1/builds") {
        const projectId = url.searchParams.get("projectId") || "";
        if (shouldUseRemoteWorker(req)) {
          const jobs = await remoteWorker.listJobsForUser(projectId, { headers: req.headers });
          return sendJson(res, 200, { jobs });
        }
        return sendJson(res, 200, { jobs: buildManager.listJobsForUser(authUser.uid, projectId) });
      }

      if (req.method === "GET" && pathname === "/v1/builds/capabilities") {
        if (shouldUseRemoteWorker(req)) {
          const remoteCaps = await remoteWorker.getCapabilities({ headers: req.headers });
          return sendJson(res, 200, remoteCaps);
        }
        return sendJson(res, 200, buildManager.getCapabilities());
      }

      if (req.method === "POST" && pathname === "/v1/builds") {
        const body = await readJsonBody(req);
        const buildPayload = {
          userId: authUser.uid,
          projectId: String(body.projectId || "default"),
          buildType: body.buildType || "DEBUG",
          appName: body.appName,
          packageName: body.packageName,
          versionName: body.versionName || "1.0.0",
          versionCode: body.versionCode || 1,
          runUnitTests: Boolean(body.runUnitTests),
          files: body.files
        };
        const job = shouldUseRemoteWorker(req)
          ? await remoteWorker.enqueueBuild(buildPayload, { headers: req.headers })
          : await buildManager.enqueueBuild(buildPayload);
        return sendJson(res, 202, job);
      }

      const buildMatch = pathname.match(/^\/v1\/builds\/([A-Za-z0-9_\-]+)$/);
      if (req.method === "GET" && buildMatch) {
        if (shouldUseRemoteWorker(req)) {
          const job = await remoteWorker.getJob(buildMatch[1], { headers: req.headers });
          if (!job) return sendJson(res, 404, { error: "Build job not found." });
          return sendJson(res, 200, job);
        }
        const job = buildManager.getJob(buildMatch[1]);
        if (!job) return sendJson(res, 404, { error: "Build job not found." });
        if (job.userId !== authUser.uid) {
          return sendJson(res, 403, { error: "Forbidden: build job belongs to another user." });
        }
        return sendJson(res, 200, job);
      }

      const artifactMatch = pathname.match(/^\/v1\/artifacts\/([A-Za-z0-9_\-]+)\/apk$/);
      if (req.method === "GET" && artifactMatch) {
        if (shouldUseRemoteWorker(req)) {
          const remoteArt = await remoteWorker.downloadArtifact(artifactMatch[1], {
            headers: req.headers
          });
          res.writeHead(remoteArt.statusCode || 200, {
            "content-type": remoteArt.contentType,
            "content-length": remoteArt.buffer.length,
            "content-disposition": remoteArt.contentDisposition,
            ...(remoteArt.sha256 ? { "x-artifact-sha256": remoteArt.sha256 } : {})
          });
          res.end(remoteArt.buffer);
          return;
        }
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
          return sendJson(res, 410, { error: "APK binary no longer exists on server." });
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

      // === MYRAA AI STUDIO: MULTI-AI ANDROID APP BUILDER ROUTES ===
      if (req.method === "GET" && pathname === "/v1/studio/projects") {
        return sendJson(res, 200, { projects: studioStore.listProjects(authUser.uid) });
      }

      if (req.method === "POST" && pathname === "/v1/studio/projects") {
        const body = await readJsonBody(req);
        const created = studioStore.createProject(authUser.uid, {
          name: body.name,
          packageName: body.packageName,
          description: body.description,
          compileSdk: body.compileSdk,
          minSdk: body.minSdk,
          targetSdk: body.targetSdk,
          kotlinVersion: body.kotlinVersion,
          agpVersion: body.agpVersion,
          gradleVersion: body.gradleVersion,
          versionName: body.versionName,
          versionCode: body.versionCode,
          initialFiles: Array.isArray(body.files) ? body.files : null
        });
        return sendJson(res, 201, { project: created });
      }

      const studioProjectMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)$/);
      if (studioProjectMatch) {
        const projectId = studioProjectMatch[1];
        if (req.method === "GET") {
          return sendJson(res, 200, { project: studioStore.getProject(authUser.uid, projectId) });
        }
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          const updated = studioStore.updateProjectMetadata(authUser.uid, projectId, body);
          return sendJson(res, 200, { project: updated });
        }
        if (req.method === "DELETE") {
          studioStore.deleteProject(authUser.uid, projectId);
          return sendJson(res, 200, { deleted: true, projectId });
        }
      }

      const studioFilesMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/files$/);
      if (studioFilesMatch) {
        const projectId = studioFilesMatch[1];
        const body = await readJsonBody(req);
        if (req.method === "PUT") {
          if (!body.path || typeof body.path !== "string") {
            return sendJson(res, 400, { error: "File 'path' is required." });
          }
          const updated = studioStore.upsertFile(authUser.uid, projectId, {
            filePath: body.path,
            content: body.content ?? "",
            updatedBy: body.updatedBy || "user"
          });
          return sendJson(res, 200, { project: updated });
        }
        if (req.method === "DELETE") {
          const targetPath = String(body.path || url.searchParams.get("path") || "");
          if (!targetPath) {
            return sendJson(res, 400, { error: "File 'path' is required to delete." });
          }
          const updated = studioStore.deleteFile(authUser.uid, projectId, targetPath);
          return sendJson(res, 200, { project: updated });
        }
      }

      const studioValidateMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/validate$/);
      if (req.method === "POST" && studioValidateMatch) {
        const project = studioStore.getProject(authUser.uid, studioValidateMatch[1]);
        const report = integrationEngine.integrate({
          project,
          existingFiles: project.files,
          specialistContributions: [],
          incremental: true
        });
        return sendJson(res, 200, {
          valid: report.valid,
          errors: report.errors,
          warnings: report.warnings
        });
      }

      const studioSnapMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/snapshots$/);
      if (req.method === "POST" && studioSnapMatch) {
        const body = await readJsonBody(req);
        const result = studioStore.createSnapshot(authUser.uid, studioSnapMatch[1], {
          summary: body.summary || "Manual workspace snapshot",
          createdBy: "user",
          changelog: Array.isArray(body.changelog) ? body.changelog : []
        });
        return sendJson(res, 201, result);
      }

      const studioRestoreMatch = pathname.match(
        /^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/snapshots\/([A-Za-z0-9_\-]+)\/restore$/
      );
      if (req.method === "POST" && studioRestoreMatch) {
        const result = studioStore.restoreSnapshot(
          authUser.uid,
          studioRestoreMatch[1],
          studioRestoreMatch[2]
        );
        return sendJson(res, 200, result);
      }

      const studioGenMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/generate$/);
      if (req.method === "POST" && studioGenMatch) {
        const body = await readJsonBody(req);
        const generated = await appGenTeam.generateOrUpdateApp({
          userId: authUser.uid,
          projectId: studioGenMatch[1],
          prompt: String(body.prompt || ""),
          mode: body.mode || "AUTO"
        });
        return sendJson(res, 200, generated);
      }

      const studioStreamMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/stream$/);
      if (req.method === "POST" && studioStreamMatch) {
        const body = await readJsonBody(req);
        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) abortController.abort();
        });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        try {
          const result = await appGenTeam.generateOrUpdateApp({
            userId: authUser.uid,
            projectId: studioStreamMatch[1],
            prompt: String(body.prompt || ""),
            mode: body.mode || "AUTO",
            signal: abortController.signal,
            onProgress: (evt) => {
              if (!res.writableEnded && !abortController.signal.aborted) {
                res.write(`data: ${JSON.stringify({ progress: evt })}\n\n`);
              }
            }
          });
          if (!res.writableEnded && !abortController.signal.aborted) {
            res.write(`data: ${JSON.stringify({ done: true, result })}\n\n`);
          }
        } catch (err) {
          if (!res.writableEnded && !abortController.signal.aborted) {
            res.write(
              `data: ${JSON.stringify({
                error: sanitizeAiError(err),
                errorCode: err?.errorCode || "PROVIDER_ERROR",
                errorCategory: err?.errorCategory || "PROVIDER_UNAVAILABLE",
                httpStatus: err?.statusCode || 502
              })}\n\n`
            );
          }
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const studioBuildMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/build$/);
      if (req.method === "POST" && studioBuildMatch) {
        const body = await readJsonBody(req);
        const project = studioStore.getProject(authUser.uid, studioBuildMatch[1]);
        const buildPayload = {
          userId: authUser.uid,
          projectId: project.projectId,
          buildType: body.buildType || "DEBUG",
          appName: project.name,
          packageName: project.packageName,
          versionName: project.versionName,
          versionCode: project.versionCode,
          runUnitTests: Boolean(body.runUnitTests),
          files: project.files.map((f) => ({ path: f.path, content: f.content }))
        };
        const job = shouldUseRemoteWorker(req)
          ? await remoteWorker.enqueueBuild(buildPayload, { headers: req.headers })
          : await buildManager.enqueueBuild(buildPayload);
        studioStore.recordBuildResult(authUser.uid, project.projectId, job, []);
        return sendJson(res, 202, { job });
      }

      const studioBuildRepairMatch = pathname.match(
        /^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/build-and-repair$/
      );
      if (req.method === "POST" && studioBuildRepairMatch) {
        const body = await readJsonBody(req);
        const outcome = await autoBuildRepair.buildAndRepair({
          userId: authUser.uid,
          projectId: studioBuildRepairMatch[1],
          buildType: body.buildType || "DEBUG",
          maxRepairAttempts: body.maxRepairAttempts ?? 2,
          runUnitTests: Boolean(body.runUnitTests),
          buildBackend: shouldUseRemoteWorker(req) ? remoteWorker : buildManager,
          requestHeaders: req.headers
        });
        return sendJson(res, 200, outcome);
      }

      const studioRecordBuildMatch = pathname.match(
        /^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/builds\/([A-Za-z0-9_\-]+)\/sync$/
      );
      if (req.method === "POST" && studioRecordBuildMatch) {
        const body = await readJsonBody(req);
        const targetProjectId = studioRecordBuildMatch[1];
        const targetJobId = studioRecordBuildMatch[2];
        let job = shouldUseRemoteWorker(req)
          ? await remoteWorker.getJob(targetJobId, { headers: req.headers })
          : buildManager.getJob(targetJobId);
        if (!job && body?.job && typeof body.job === "object" && body.job.jobId === targetJobId) {
          if (body.job.userId && body.job.userId !== authUser.uid) {
            return sendJson(res, 403, { error: "Forbidden." });
          }
          job = { ...body.job, userId: authUser.uid, projectId: targetProjectId };
        }
        if (!job) return sendJson(res, 404, { error: "Build job not found." });
        if (job.userId !== authUser.uid) return sendJson(res, 403, { error: "Forbidden." });
        const updated = studioStore.recordBuildResult(authUser.uid, targetProjectId, job);
        return sendJson(res, 200, { project: updated, job });
      }

      const studioExportMatch = pathname.match(/^\/v1\/studio\/projects\/([A-Za-z0-9_\-]+)\/export$/);
      if (req.method === "GET" && studioExportMatch) {
        const project = studioStore.getProject(authUser.uid, studioExportMatch[1]);
        const safeSlug =
          project.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "myraa-android-app";
        const zipBuf = buildProjectZipArchive(project.files, {
          rootDir: safeSlug,
          timestampMs: project.updatedAtEpochMs
        });
        res.writeHead(200, {
          "content-type": "application/zip",
          "content-length": zipBuf.length,
          "content-disposition": `attachment; filename="${safeSlug}-source.zip"`
        });
        res.end(zipBuf);
        return;
      }

      return sendJson(res, 404, { error: "Endpoint not found." });
    } catch (err) {
      if (err instanceof AuthError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode || "FIREBASE_AUTH_REQUIRED"
        });
      }
      if (err instanceof StudioStoreError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode || "STUDIO_ERROR"
        });
      }
      if (err instanceof VaultError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode || "CONFIGURATION_ERROR",
          errorCategory: "CONFIGURATION_ERROR"
        });
      }
      if (err instanceof AppCheckRegistrarError) {
        return sendJson(res, err.statusCode, { error: err.message, code: err.code });
      }
      if (err instanceof BuildValidationError) {
        return sendJson(res, 400, { error: err.message });
      }
      if (err instanceof BuildWorkerUnavailableError || err instanceof RemoteWorkerRequestError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode,
          errorCategory: err.errorCategory,
          ...(err.capabilities ? { capabilities: err.capabilities } : {})
        });
      }
      if (err instanceof ProviderCallError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          errorCode: err.errorCode,
          errorCategory: err.errorCategory || "PROVIDER_UNAVAILABLE"
        });
      }
      const status = err?.statusCode || 500;
      return sendJson(res, status, { error: err?.message || "Internal server error." });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 8088);
  const server = createMyraaBackendServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`MYRAA Backend & SAKIB AI Server listening on :${port}`);
  });
}
