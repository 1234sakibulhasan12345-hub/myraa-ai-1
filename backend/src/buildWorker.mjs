import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseGradleErrors } from "./appBuilder/MyraaGradleErrorParser.mjs";
import {
  BuildValidationError,
  inspectBuildFiles,
  resolveInsideWorkspace,
  validateProjectMetadata
} from "./buildSecurity.mjs";

export const CANONICAL_ANDROID_SDK_ROOT = "/opt/android-sdk";

export class BuildWorkerUnavailableError extends Error {
  constructor(message, capabilities = null) {
    super(message);
    this.name = "BuildWorkerUnavailableError";
    this.statusCode = 503;
    this.errorCode = "BUILD_WORKER_NOT_READY";
    this.errorCategory = "CONFIGURATION_ERROR";
    this.capabilities = capabilities;
  }
}

function appendBoundedLog(job, line) {
  const clean = String(line || "");
  if (!clean) return;
  job.logs.push(clean);
  if (job.logs.length > 500) {
    job.logs.splice(0, job.logs.length - 500);
  }
}

async function fileExists(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath) {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function isDirSync(dirPath) {
  try {
    return Boolean(dirPath) && fsSync.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isFileSync(filePath) {
  try {
    return Boolean(filePath) && fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function listSubdirsSync(parentDir) {
  if (!isDirSync(parentDir)) return [];
  try {
    return fsSync
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

async function findApkFiles(rootDir) {
  const found = [];
  if (!(await dirExists(rootDir))) return found;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".apk")) {
        found.push(fullPath);
      }
    }
  }
  return found;
}

export async function verifyZipMagicAndSha256(apkPath) {
  const bytes = await fs.readFile(apkPath);
  if (bytes.length < 64) {
    throw new Error("APK file is empty or too small to be a valid Android package.");
  }
  // ZIP local file header magic bytes: PK\x03\x04
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error("Output artifact failed ZIP/APK magic header check.");
  }
  const hasManifest = bytes.includes(Buffer.from("AndroidManifest.xml"));
  const hasDex = bytes.includes(Buffer.from("classes.dex")) || bytes.includes(Buffer.from(".dex"));
  if (!hasManifest) {
    throw new Error("Output APK archive does not contain AndroidManifest.xml.");
  }
  if (!hasDex) {
    throw new Error("Output APK archive does not contain compiled DEX bytecode (classes.dex).");
  }
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { sizeBytes: bytes.length, sha256, hasManifest, hasDex };
}

function runSubprocess({ command, args, cwd, env, timeoutMs, onLog }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const handleChunk = (chunk) => {
      const lines = chunk.toString("utf8").split(/\r?\n/);
      for (const line of lines) {
        if (line.trim()) onLog(line);
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);

    child.on("error", (err) => {
      clearTimeout(timer);
      onLog(`[worker-error] ${err.message}`);
      resolve({ exitCode: -1, timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, timedOut });
    });
  });
}

export function resolveDefaultSdkRoot(options = {}, env = process.env) {
  const explicit = String(options.androidSdkRoot || "").trim();
  if (explicit) return explicit;

  const envSdkRoot = String(env.ANDROID_SDK_ROOT || "").trim();
  const envAndroidHome = String(env.ANDROID_HOME || "").trim();
  if (envSdkRoot && isDirSync(envSdkRoot)) return envSdkRoot;
  if (envAndroidHome && isDirSync(envAndroidHome)) return envAndroidHome;

  // Docker Build Worker canonical SDK location
  if (isDirSync(CANONICAL_DOCKER_SDK_ROOT)) return CANONICAL_DOCKER_SDK_ROOT;
  // Support hosts where ANDROID_SDK_ROOT / ANDROID_HOME wasn't exported but /opt/android/sdk exists
  if (isDirSync("/opt/android/sdk")) return "/opt/android/sdk";

  return envSdkRoot || envAndroidHome || CANONICAL_DOCKER_SDK_ROOT;
}

const CANONICAL_DOCKER_SDK_ROOT = CANONICAL_ANDROID_SDK_ROOT;

function resolveApksignerBin(options, env, sdkRoot) {
  const explicit = String(options.apksignerBin || env.APKSIGNER_BIN || "").trim();
  if (explicit && isFileSync(explicit)) return explicit;

  const buildToolsVersions = listSubdirsSync(path.join(sdkRoot, "build-tools"));
  for (const version of buildToolsVersions) {
    const candidate = path.join(sdkRoot, "build-tools", version, "apksigner");
    if (isFileSync(candidate)) return candidate;
  }

  return explicit || path.join(sdkRoot, "build-tools", "36.0.0", "apksigner");
}

function resolveGradleBin(options, env) {
  const explicit = String(options.gradleBin || env.GRADLE_BIN || "").trim();
  if (explicit) return explicit;
  if (isFileSync("/opt/gradle/gradle-9.3.1/bin/gradle")) {
    return "/opt/gradle/gradle-9.3.1/bin/gradle";
  }
  return "gradle";
}

function isBinaryAvailable(binName, pathEnv = process.env.PATH || "") {
  if (!binName) return false;
  if (binName.includes(path.sep)) {
    return isFileSync(binName);
  }
  const dirs = String(pathEnv).split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    if (isFileSync(candidate)) return true;
  }
  return false;
}

export function createBuildQueueManager(options = {}) {
  const env = options.env || process.env;
  const sdkRoot = resolveDefaultSdkRoot(options, env);
  const gradleBin = resolveGradleBin(options, env);
  const apksignerBin = resolveApksignerBin(options, env, sdkRoot);
  const artifactDir = options.artifactDir || env.ARTIFACT_DIR || path.join(os.tmpdir(), "myraa-artifacts");
  const buildTimeoutMs = Number(options.buildTimeoutMs || env.BUILD_TIMEOUT_MS || 240_000);
  const artifactTtlMs = Number(options.artifactTtlMs || env.ARTIFACT_TTL_MS || 86_400_000);
  const maxConcurrentBuilds = Math.max(1, Number(options.maxConcurrentBuilds || env.MAX_CONCURRENT_BUILDS || 2));
  const gradleOffline = options.gradleOffline ?? (env.GRADLE_OFFLINE === "true");

  const jobs = new Map();
  const pendingQueue = [];
  let activeCount = 0;

  function getCapabilities() {
    const pathEnv = env.PATH ?? process.env.PATH ?? "";
    const sdkFound = isDirSync(sdkRoot);
    const installedPlatforms = listSubdirsSync(path.join(sdkRoot, "platforms")).filter((name) =>
      name.startsWith("android-")
    );
    const installedBuildTools = listSubdirsSync(path.join(sdkRoot, "build-tools"));
    const platformsFound = installedPlatforms.length > 0;
    const buildToolsFound = installedBuildTools.length > 0;
    const gradleAvailable = isBinaryAvailable(gradleBin, pathEnv);
    const javaHome = String(env.JAVA_HOME || "").trim();
    const javaAvailable =
      Boolean(javaHome && isDirSync(javaHome) && isFileSync(path.join(javaHome, "bin", "java"))) ||
      isBinaryAvailable("java", pathEnv);
    const apksignerFound = isFileSync(apksignerBin);

    const missingTools = [];
    if (!javaAvailable) missingTools.push("Java JDK (java / JAVA_HOME)");
    if (!sdkFound) missingTools.push(`Android SDK (${sdkRoot})`);
    if (sdkFound && !platformsFound) missingTools.push(`Android SDK Platforms (${sdkRoot}/platforms/android-*)`);
    if (sdkFound && !buildToolsFound) missingTools.push(`Android Build Tools (${sdkRoot}/build-tools)`);
    if (!gradleAvailable) missingTools.push(`Gradle (${gradleBin})`);
    if (!apksignerFound) missingTools.push(`apksigner (${apksignerBin})`);

    const apkBuildReady =
      sdkFound &&
      platformsFound &&
      buildToolsFound &&
      gradleAvailable &&
      javaAvailable &&
      apksignerFound;

    return {
      apkBuildReady,
      workerMode: "LOCAL_TOOLCHAIN",
      executionTarget: "local",
      workerUrlConfigured: false,
      workerReachable: true,
      androidSdkFound: sdkFound,
      sdkRoot,
      androidHome: sdkRoot,
      androidSdkRoot: sdkRoot,
      platformsFound,
      installedPlatforms,
      buildToolsFound,
      installedBuildTools,
      gradleBin,
      gradleAvailable,
      javaAvailable,
      apksignerBin,
      apksignerFound,
      gradleOffline,
      maxConcurrentBuilds,
      buildTimeoutMs,
      missingTools,
      advisoryMessage: apkBuildReady
        ? `Docker/Android build toolchain verified at ${sdkRoot} (JDK, Gradle, Platforms: ${installedPlatforms.join(", ")}, Build-Tools: ${installedBuildTools.join(", ")}, apksigner).`
        : `Android build toolchain incomplete on this host (missing: ${missingTools.join("; ")}). Deploy backend/Dockerfile (render.worker.yaml) with ANDROID_HOME=/opt/android-sdk and configure BUILD_WORKER_URL.`
    };
  }

  async function enqueueBuild({
    userId,
    projectId,
    buildType = "DEBUG",
    appName,
    packageName,
    versionName = "1.0.0",
    versionCode = 1,
    runUnitTests = false,
    files
  }) {
    const normalizedBuildType = String(buildType || "DEBUG").toUpperCase();
    if (normalizedBuildType !== "DEBUG" && normalizedBuildType !== "RELEASE") {
      throw new BuildValidationError("buildType must be 'DEBUG' or 'RELEASE'.");
    }

    if (normalizedBuildType === "RELEASE") {
      const ksPath = (env.RELEASE_KEYSTORE_PATH || "").trim();
      const ksPass = (env.RELEASE_KEYSTORE_PASS || "").trim();
      if (!ksPath || !ksPass) {
        throw new BuildValidationError(
          "RELEASE builds require server signing configuration (RELEASE_KEYSTORE_PATH / RELEASE_KEYSTORE_PASS). Use DEBUG build or configure release keystore on build server."
        );
      }
    }

    validateProjectMetadata({ appName, packageName, versionName, versionCode });
    const sanitizedFiles = inspectBuildFiles(files);

    // Preflight verify Java, Android SDK, Platforms, Build Tools, Gradle & apksigner BEFORE accepting the build job
    const caps = getCapabilities();
    if (!caps.apkBuildReady) {
      throw new BuildWorkerUnavailableError(caps.advisoryMessage, caps);
    }

    const jobId = `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = Date.now();
    const job = {
      jobId,
      userId,
      projectId,
      buildType: normalizedBuildType,
      appName: appName.trim(),
      packageName,
      versionName,
      versionCode: Number(versionCode),
      runUnitTests: Boolean(runUnitTests),
      status: "QUEUED",
      logs: [
        `[${new Date(now).toISOString()}] Job ${jobId} queued (${normalizedBuildType}). Verified SDK at ${sdkRoot}.`
      ],
      errorSummary: "",
      parsedErrors: [],
      createdAtEpochMs: now,
      startedAtEpochMs: null,
      finishedAtEpochMs: null,
      durationMs: 0,
      artifact: null,
      _sanitizedFiles: sanitizedFiles
    };

    jobs.set(jobId, job);
    pendingQueue.push(jobId);
    pumpQueue();
    return serializeJob(job);
  }

  function pumpQueue() {
    while (activeCount < maxConcurrentBuilds && pendingQueue.length > 0) {
      const nextJobId = pendingQueue.shift();
      const job = jobs.get(nextJobId);
      if (!job) continue;
      activeCount += 1;
      executeJob(job).finally(() => {
        activeCount -= 1;
        pumpQueue();
      });
    }
  }

  async function executeJob(job) {
    const startedAt = Date.now();
    job.startedAtEpochMs = startedAt;
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `myraa-build-${job.jobId}-`));

    try {
      job.status = "PREPARING_WORKSPACE";
      appendBoundedLog(job, `Prepared isolated workspace: ${workDir}`);

      const caps = getCapabilities();
      if (!caps.apkBuildReady) {
        throw new Error(caps.advisoryMessage);
      }

      for (const file of job._sanitizedFiles) {
        const { resolvedTarget } = resolveInsideWorkspace(workDir, file.path);
        await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
        await fs.writeFile(resolvedTarget, file.content, "utf8");
      }

      // Write server-controlled local.properties inside the isolated workspace ONLY using verified SDK path
      const normalizedSdkDir = sdkRoot.replace(/\\/g, "/");
      await fs.writeFile(
        path.join(workDir, "local.properties"),
        `sdk.dir=${normalizedSdkDir}\n`,
        "utf8"
      );
      appendBoundedLog(
        job,
        `Configured Gradle SDK discovery (ANDROID_HOME=${sdkRoot}, ANDROID_SDK_ROOT=${sdkRoot}, local.properties sdk.dir=${normalizedSdkDir}).`
      );

      // Build sanitized child environment — strip ALL external AI keys & host secrets
      const sanitizedEnv = {
        PATH: env.PATH || process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: env.HOME || os.homedir(),
        JAVA_HOME: env.JAVA_HOME || "",
        ANDROID_SDK_ROOT: sdkRoot,
        ANDROID_HOME: sdkRoot,
        GRADLE_USER_HOME: env.GRADLE_USER_HOME || path.join(os.homedir(), ".gradle")
      };

      job.status = "RUNNING_GRADLE";
      const gradleTask = job.buildType === "RELEASE" ? ":app:assembleRelease" : ":app:assembleDebug";
      const gradleArgs = ["--no-daemon", "--console=plain", gradleTask];
      if (job.runUnitTests && job.buildType === "DEBUG") {
        gradleArgs.push(":app:testDebugUnitTest");
      }
      if (gradleOffline) {
        gradleArgs.unshift("--offline");
      }

      appendBoundedLog(job, `Executing: ${gradleBin} ${gradleArgs.join(" ")}`);
      const result = await runSubprocess({
        command: gradleBin,
        args: gradleArgs,
        cwd: workDir,
        env: sanitizedEnv,
        timeoutMs: buildTimeoutMs,
        onLog: (line) => appendBoundedLog(job, line)
      });

      if (result.timedOut) {
        throw new Error(`Build timed out after ${Math.round(buildTimeoutMs / 1000)}s.`);
      }
      if (result.exitCode !== 0) {
        throw new Error(`Gradle failed with exit code ${result.exitCode}. Inspect build log for details.`);
      }

      job.status = "VALIDATING_APK";
      appendBoundedLog(job, "Inspecting generated APK outputs...");
      const apkDir = path.join(workDir, "app", "build", "outputs", "apk");
      const candidates = await findApkFiles(apkDir);
      const preferred =
        candidates.find((p) => p.endsWith("-debug.apk") || p.endsWith("-release.apk")) || candidates[0];

      if (!preferred) {
        throw new Error("Gradle completed without producing an .apk artifact.");
      }

      const { sizeBytes, sha256, hasManifest, hasDex } = await verifyZipMagicAndSha256(preferred);
      appendBoundedLog(
        job,
        `Verified APK structure: bytes=${sizeBytes}, sha256=${sha256}, hasManifest=${hasManifest}, hasDex=${hasDex}`
      );

      if (!(await fileExists(apksignerBin))) {
        throw new Error(`apksigner binary unavailable at '${apksignerBin}'.`);
      }

      const sigRes = await runSubprocess({
        command: apksignerBin,
        args: ["verify", "--print-certs", preferred],
        cwd: workDir,
        env: sanitizedEnv,
        timeoutMs: 15_000,
        onLog: (line) => appendBoundedLog(job, `[apksigner] ${line}`)
      });
      const signatureVerified = sigRes.exitCode === 0;
      if (!signatureVerified) {
        throw new Error(`APK failed apksigner verification (exit code ${sigRes.exitCode}).`);
      }

      await fs.mkdir(artifactDir, { recursive: true });
      const safeFileSlug =
        job.appName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "myraa-app";
      const fileName = `${safeFileSlug}-${job.buildType.toLowerCase()}-${job.versionName}.apk`;
      const storedApkPath = path.join(artifactDir, `${job.jobId}.apk`);
      await fs.copyFile(preferred, storedApkPath);

      const finishedAt = Date.now();
      job.finishedAtEpochMs = finishedAt;
      job.durationMs = Math.max(1, finishedAt - startedAt);
      job.artifact = {
        jobId: job.jobId,
        fileName,
        storedPath: storedApkPath,
        downloadPath: `/v1/artifacts/${job.jobId}/apk`,
        sha256,
        sizeBytes,
        buildType: job.buildType,
        apkVerified: true,
        signatureVerified,
        expiresAtEpochMs: finishedAt + artifactTtlMs
      };
      job.status = "SUCCEEDED";
      appendBoundedLog(job, `BUILD SUCCEEDED in ${job.durationMs}ms. Artifact ready: ${fileName}`);
    } catch (err) {
      const finishedAt = Date.now();
      job.finishedAtEpochMs = finishedAt;
      job.durationMs = Math.max(1, finishedAt - startedAt);
      job.status = "FAILED";
      job.errorSummary = err.message || "Unknown build failure.";
      appendBoundedLog(job, `BUILD FAILED: ${job.errorSummary}`);
      job.parsedErrors = parseGradleErrors(job.logs.join("\n"));
    } finally {
      delete job._sanitizedFiles;
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function getJob(jobId) {
    const job = jobs.get(jobId);
    return job ? serializeJob(job) : null;
  }

  function getArtifactForDownload(jobId) {
    const job = jobs.get(jobId);
    if (!job || job.status !== "SUCCEEDED" || !job.artifact) return null;
    return {
      userId: job.userId,
      ...job.artifact
    };
  }

  function listJobsForUser(userId, projectId = "") {
    const out = [];
    for (const job of jobs.values()) {
      if (job.userId !== userId) continue;
      if (projectId && job.projectId !== projectId) continue;
      out.push(serializeJob(job));
    }
    return out.sort((a, b) => b.createdAtEpochMs - a.createdAtEpochMs);
  }

  function serializeJob(job) {
    return {
      jobId: job.jobId,
      userId: job.userId,
      projectId: job.projectId,
      buildType: job.buildType,
      appName: job.appName,
      packageName: job.packageName,
      versionName: job.versionName,
      versionCode: job.versionCode,
      status: job.status,
      logs: job.logs.join("\n"),
      errorSummary: job.errorSummary,
      parsedErrors: Array.isArray(job.parsedErrors) ? job.parsedErrors : [],
      createdAtEpochMs: job.createdAtEpochMs,
      durationMs: job.durationMs,
      artifact: job.artifact
        ? {
            jobId: job.artifact.jobId,
            fileName: job.artifact.fileName,
            downloadPath: job.artifact.downloadPath,
            sha256: job.artifact.sha256,
            sizeBytes: job.artifact.sizeBytes,
            buildType: job.artifact.buildType,
            apkVerified: job.artifact.apkVerified,
            signatureVerified: job.artifact.signatureVerified,
            expiresAtEpochMs: job.artifact.expiresAtEpochMs
          }
        : null
    };
  }

  return {
    enqueueBuild,
    getJob,
    listJobsForUser,
    getCapabilities,
    getArtifactForDownload
  };
}
