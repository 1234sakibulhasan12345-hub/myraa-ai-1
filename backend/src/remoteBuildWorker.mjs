/**
 * Remote Docker Build Worker client for forwarding MYRAA Android Gradle builds,
 * status polling, readiness capabilities, and verified APK artifact downloads
 * from the standard Node backend to the dedicated Docker Build Worker (`backend/Dockerfile`).
 *
 * Preserves Firebase Authentication, App Check headers, and per-user isolation.
 */

export class RemoteWorkerRequestError extends Error {
  constructor(message, statusCode = 502, errorCode = "BUILD_WORKER_ERROR", payload = null) {
    super(message);
    this.name = "RemoteWorkerRequestError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.errorCategory = statusCode >= 500 ? "PROVIDER_UNAVAILABLE" : "CONFIGURATION_ERROR";
    this.payload = payload;
  }
}

export function normalizeBuildWorkerUrl(rawUrl) {
  const cleaned = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    if (parsed.username || parsed.password) return "";
    const isLocalHost =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1";
    if (parsed.protocol === "https:") return cleaned;
    if (parsed.protocol === "http:" && isLocalHost) return cleaned;
    return "";
  } catch {
    return "";
  }
}

function buildForwardedHeaders(rawHeaders = {}, extraHeaders = {}) {
  const out = {
    "x-myraa-worker-hop": "1",
    ...extraHeaders
  };
  const auth = rawHeaders?.authorization || rawHeaders?.Authorization;
  if (auth) out.Authorization = String(auth);
  const appCheck = rawHeaders?.["x-firebase-appcheck"] || rawHeaders?.["X-Firebase-AppCheck"];
  if (appCheck) out["X-Firebase-AppCheck"] = String(appCheck);
  return out;
}

export function createRemoteBuildWorkerClient(options = {}) {
  const env = options.env || process.env;
  const rawWorkerUrl = options.workerUrl ?? env.BUILD_WORKER_URL ?? "";
  const workerUrl = normalizeBuildWorkerUrl(rawWorkerUrl);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const requestTimeoutMs = Number(options.requestTimeoutMs || env.BUILD_WORKER_REQUEST_TIMEOUT_MS || 20_000);

  const isConfigured = () => Boolean(workerUrl);

  async function requestJson(pathname, { method = "GET", headers = {}, body, timeoutMs } = {}) {
    if (!workerUrl) {
      throw new RemoteWorkerRequestError(
        "BUILD_WORKER_URL is not configured on backend.",
        503,
        "BUILD_WORKER_NOT_CONFIGURED"
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || requestTimeoutMs);

    let resp;
    try {
      resp = await fetchImpl(`${workerUrl}${pathname}`, {
        method,
        headers: buildForwardedHeaders(
          headers,
          body !== undefined ? { "Content-Type": "application/json" } : {}
        ),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      throw new RemoteWorkerRequestError(
        `Docker Build Worker unreachable (${workerUrl}): ${err?.message || "network error"}`,
        503,
        "BUILD_WORKER_UNREACHABLE"
      );
    }
    clearTimeout(timer);

    const rawText = await resp.text().catch(() => "");
    let json = {};
    try {
      json = rawText ? JSON.parse(rawText) : {};
    } catch {
      json = {};
    }

    if (!resp.ok) {
      const msg =
        (typeof json.error === "string" && json.error) ||
        `Docker Build Worker returned HTTP ${resp.status}.`;
      const code = typeof json.errorCode === "string" ? json.errorCode : "BUILD_WORKER_ERROR";
      throw new RemoteWorkerRequestError(msg, resp.status, code, json);
    }

    return json;
  }

  async function getCapabilities({ headers = {} } = {}) {
    if (!workerUrl) return null;
    try {
      const workerCaps = await requestJson("/v1/builds/capabilities", {
        method: "GET",
        headers,
        timeoutMs: 10_000
      });
      return {
        ...workerCaps,
        workerMode: "REMOTE_DOCKER_WORKER",
        executionTarget: workerUrl,
        workerUrlConfigured: true,
        workerReachable: true
      };
    } catch (err) {
      return {
        apkBuildReady: false,
        workerMode: "REMOTE_DOCKER_WORKER",
        executionTarget: workerUrl,
        workerUrlConfigured: true,
        workerReachable: false,
        androidSdkFound: false,
        sdkRoot: "/opt/android-sdk",
        androidHome: "/opt/android-sdk",
        androidSdkRoot: "/opt/android-sdk",
        platformsFound: false,
        installedPlatforms: [],
        buildToolsFound: false,
        installedBuildTools: [],
        gradleBin: "/opt/gradle/gradle-9.3.1/bin/gradle",
        gradleAvailable: false,
        javaAvailable: false,
        apksignerFound: false,
        gradleOffline: false,
        maxConcurrentBuilds: 0,
        buildTimeoutMs: 240_000,
        missingTools: ["Remote Docker Build Worker connection"],
        workerError: err?.message || "Docker Build Worker unreachable",
        advisoryMessage: `Configured Docker Build Worker (${workerUrl}) failed readiness check: ${err?.message || "unreachable"}`
      };
    }
  }

  async function enqueueBuild(payload, { headers = {} } = {}) {
    return requestJson("/v1/builds", {
      method: "POST",
      headers,
      body: payload,
      timeoutMs: 30_000
    });
  }

  async function getJob(jobId, { headers = {} } = {}) {
    try {
      return await requestJson(`/v1/builds/${encodeURIComponent(jobId)}`, {
        method: "GET",
        headers,
        timeoutMs: 15_000
      });
    } catch (err) {
      if (err instanceof RemoteWorkerRequestError && err.statusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async function listJobsForUser(projectId = "", { headers = {} } = {}) {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    const data = await requestJson(`/v1/builds${query}`, {
      method: "GET",
      headers,
      timeoutMs: 15_000
    });
    return Array.isArray(data?.jobs) ? data.jobs : [];
  }

  async function downloadArtifact(jobId, { headers = {} } = {}) {
    if (!workerUrl) {
      throw new RemoteWorkerRequestError(
        "BUILD_WORKER_URL is not configured on backend.",
        503,
        "BUILD_WORKER_NOT_CONFIGURED"
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);

    let resp;
    try {
      resp = await fetchImpl(`${workerUrl}/v1/artifacts/${encodeURIComponent(jobId)}/apk`, {
        method: "GET",
        headers: buildForwardedHeaders(headers),
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      throw new RemoteWorkerRequestError(
        `Docker Build Worker artifact fetch failed: ${err?.message || "network error"}`,
        503,
        "BUILD_WORKER_UNREACHABLE"
      );
    }
    clearTimeout(timer);

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = {};
      }
      throw new RemoteWorkerRequestError(
        json.error || `Failed to download APK from Docker Build Worker (HTTP ${resp.status}).`,
        resp.status,
        json.errorCode || "BUILD_WORKER_ERROR",
        json
      );
    }

    const buffer = Buffer.from(await resp.arrayBuffer());
    return {
      statusCode: resp.status,
      contentType: resp.headers.get("content-type") || "application/vnd.android.package-archive",
      contentDisposition:
        resp.headers.get("content-disposition") || `attachment; filename="${jobId}.apk"`,
      sha256: resp.headers.get("x-artifact-sha256") || "",
      buffer
    };
  }

  return {
    workerUrl,
    isConfigured,
    getCapabilities,
    enqueueBuild,
    getJob,
    listJobsForUser,
    downloadArtifact
  };
}
