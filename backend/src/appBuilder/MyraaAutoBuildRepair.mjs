import { extractGeneratedFilesFromAi } from "./MyraaAppGenerationTeam.mjs";
import { parseGradleErrors } from "./MyraaGradleErrorParser.mjs";
import { MyraaProjectIntegrationEngine } from "./MyraaProjectIntegrationEngine.mjs";

export class MyraaAutoBuildRepair {
  constructor({ masterOrchestrator, projectStore, buildManager, integrationEngine } = {}) {
    this.masterOrchestrator = masterOrchestrator;
    this.projectStore = projectStore;
    this.buildManager = buildManager;
    this.integrationEngine = integrationEngine || new MyraaProjectIntegrationEngine();
  }

  async _waitForBuildCompletion(
    userId,
    jobId,
    timeoutMs = 260_000,
    buildBackend = this.buildManager,
    requestHeaders = {}
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await buildBackend.getJob(jobId, { headers: requestHeaders });
      if (!job) {
        throw new Error(`Build job '${jobId}' disappeared during execution.`);
      }
      if (job.status === "SUCCEEDED" || job.status === "FAILED") {
        return job;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
    throw new Error(`Timed out waiting for Gradle build job '${jobId}'.`);
  }

  async _runBuildFixerAi({ userId, project, parsedErrors, rawLog }) {
    const freeModels = this.masterOrchestrator.modelRegistry.getModels({
      userId,
      includePaid: false
    });
    const available = freeModels.filter((m) => m.availability === "AVAILABLE");
    if (available.length === 0) {
      throw new Error("No connected free AI model available to run Build Fixer.");
    }

    const targets = available.map((m) => ({
      providerId: m.providerId,
      modelId: m.modelId,
      freeEligible: true
    }));

    const referencedFiles = new Set(parsedErrors.map((e) => e.file).filter(Boolean));
    referencedFiles.add("app/build.gradle.kts");
    referencedFiles.add("app/src/main/AndroidManifest.xml");

    const fileSnippets = project.files
      .filter((f) => referencedFiles.has(f.path) || f.path.endsWith("MainActivity.kt"))
      .map((f) => `=== ${f.path} ===\n${f.content.slice(0, 6000)}`)
      .join("\n\n");

    const tailLog = String(rawLog || "")
      .split(/\r?\n/)
      .slice(-60)
      .join("\n");

    const res = await this.masterOrchestrator.fallbackManager.invokeWithFallback({
      primaryTarget: targets[0],
      fallbackQueue: targets.slice(1),
      allowFallback: true,
      systemPrompt:
        "You are the Build Fixer Specialist in MYRAA AI Studio. Analyze exact Gradle/Kotlin/AAPT2 compiler errors and return minimal valid patches as JSON ONLY: `{ \"summary\": \"root cause & fix\", \"files\": [{ \"path\": \"relative/path\", \"content\": \"full fixed file content\" }] }`. Never add secrets or unsafe Gradle exec calls.",
      prompt: `Project: ${project.name} (${project.packageName})
Parsed Build Errors:
${JSON.stringify(parsedErrors, null, 2)}

Gradle Output Tail:
${tailLog}

Relevant Workspace Files:
${fileSnippets}`,
      jsonMode: true,
      userId,
      timeoutMs: 35_000
    });

    const parsed = extractGeneratedFilesFromAi(res.text);
    return {
      providerId: res.providerId,
      modelId: res.modelId,
      summary: parsed.summary || "Build Fixer applied targeted compiler patch",
      files: parsed.files
    };
  }

  /**
   * Executes a single Build -> (if failed, bounded Build Fixer AI -> Validate -> Snapshot -> Rebuild).
   */
  async buildAndRepair({
    userId,
    projectId,
    buildType = "DEBUG",
    maxRepairAttempts = 2,
    runUnitTests = false,
    onProgress,
    buildBackend,
    requestHeaders = {}
  }) {
    const activeBackend = buildBackend || this.buildManager;
    const cappedRetries = Math.max(0, Math.min(3, Number(maxRepairAttempts ?? 2)));
    const repairHistory = [];
    let project = this.projectStore.getProject(userId, projectId);

    const runSingleBuild = async () => {
      const queued = await activeBackend.enqueueBuild(
        {
          userId,
          projectId,
          buildType,
          appName: project.name,
          packageName: project.packageName,
          versionName: project.versionName,
          versionCode: project.versionCode,
          runUnitTests,
          files: project.files.map((f) => ({ path: f.path, content: f.content }))
        },
        { headers: requestHeaders }
      );
      onProgress?.({ stage: "BUILDING", job: queued });
      const finalJob = await this._waitForBuildCompletion(
        userId,
        queued.jobId,
        260_000,
        activeBackend,
        requestHeaders
      );
      const parsedErrors =
        finalJob.status === "FAILED"
          ? parseGradleErrors(finalJob.logs + "\n" + (finalJob.errorSummary || ""))
          : [];
      const enrichedJob = { ...finalJob, parsedErrors };
      project = this.projectStore.recordBuildResult(userId, projectId, enrichedJob, repairHistory);
      return enrichedJob;
    };

    let currentJob = await runSingleBuild();
    if (currentJob.status === "SUCCEEDED" || cappedRetries === 0) {
      return {
        project,
        finalJob: currentJob,
        repairAttempts: repairHistory
      };
    }

    for (let attempt = 1; attempt <= cappedRetries; attempt++) {
      const parsedErrors =
        currentJob.parsedErrors && currentJob.parsedErrors.length > 0
          ? currentJob.parsedErrors
          : parseGradleErrors(currentJob.logs);

      onProgress?.({
        stage: "REPAIRING",
        attempt,
        maxRepairAttempts: cappedRetries,
        parsedErrors
      });

      let fixResult;
      try {
        fixResult = await this._runBuildFixerAi({
          userId,
          project,
          parsedErrors,
          rawLog: currentJob.logs
        });
      } catch (aiErr) {
        repairHistory.push({
          attempt,
          status: "AI_REPAIR_ERROR",
          error: aiErr?.message || "Build Fixer AI call failed."
        });
        break;
      }

      if (!fixResult.files || fixResult.files.length === 0) {
        repairHistory.push({
          attempt,
          providerId: fixResult.providerId,
          modelId: fixResult.modelId,
          status: "NO_PATCH_PRODUCED",
          summary: fixResult.summary
        });
        break;
      }

      const integrated = this.integrationEngine.integrate({
        project,
        existingFiles: project.files,
        specialistContributions: [{ role: "Build Fixer", files: fixResult.files }],
        incremental: true
      });

      if (!integrated.valid) {
        repairHistory.push({
          attempt,
          providerId: fixResult.providerId,
          modelId: fixResult.modelId,
          status: "STATIC_VALIDATION_REJECTED",
          errors: integrated.errors
        });
        break;
      }

      const saved = this.projectStore.applyIntegratedFilesWithBackup(userId, projectId, {
        files: integrated.files,
        summary: `Auto-repair attempt #${attempt}: ${fixResult.summary}`,
        createdBy: `Build Fixer (${fixResult.providerId})`,
        changelog: integrated.changelog
      });
      project = saved.project;

      const rebuildJob = await runSingleBuild();
      repairHistory.push({
        attempt,
        providerId: fixResult.providerId,
        modelId: fixResult.modelId,
        summary: fixResult.summary,
        patchedFiles: fixResult.files.map((f) => f.path),
        snapshotId: saved.snapshot.snapshotId,
        rebuildJobId: rebuildJob.jobId,
        rebuildStatus: rebuildJob.status
      });

      project = this.projectStore.recordBuildResult(userId, projectId, rebuildJob, repairHistory);
      currentJob = rebuildJob;
      if (rebuildJob.status === "SUCCEEDED") {
        break;
      }
    }

    return {
      project,
      finalJob: currentJob,
      repairAttempts: repairHistory
    };
  }
}
