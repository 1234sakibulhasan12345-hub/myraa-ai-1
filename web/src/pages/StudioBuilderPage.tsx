import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  FilePlus2,
  FolderTree,
  History,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wrench
} from "lucide-react";
import { normalizeBackendUrl, validateOptionalWorkerUrl } from "../config/firebaseConfig";
import { backendClient } from "../services/backendClient";
import type {
  BuildWorkerCapabilities,
  StudioBuildJob,
  StudioProject,
  StudioProjectSummary,
  StudioRepairAttempt,
  StudioTeamStreamProgress
} from "../types/myraa";
import { StudioApkPanel } from "../components/StudioApkPanel";
import { StudioTeamTimeline } from "../components/StudioTeamTimeline";

interface StudioBuilderPageProps {
  backendUrl: string;
  buildWorkerUrl?: string;
  onSaveBuildWorkerUrl?: (newUrl: string) => Promise<void>;
}

export function StudioBuilderPage({
  backendUrl,
  buildWorkerUrl = "",
  onSaveBuildWorkerUrl
}: StudioBuilderPageProps) {
  const effectiveBuildUrl = normalizeBackendUrl(buildWorkerUrl || backendUrl);
  const usesDedicatedWorker = Boolean(
    buildWorkerUrl && normalizeBackendUrl(buildWorkerUrl) !== normalizeBackendUrl(backendUrl)
  );

  const [projects, setProjects] = useState<StudioProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<StudioProject | null>(null);
  const [capabilities, setCapabilities] = useState<BuildWorkerCapabilities | null>(null);
  const [workerUrlDraft, setWorkerUrlDraft] = useState(buildWorkerUrl);

  const [selectedPath, setSelectedPath] = useState<string>("");
  const [editorContent, setEditorContent] = useState<string>("");
  const [dirty, setDirty] = useState(false);

  const [promptInput, setPromptInput] = useState("");
  const [promptMode, setPromptMode] = useState<"AUTO" | "CREATE" | "MODIFY">("AUTO");
  const [isGenerating, setIsGenerating] = useState(false);
  const [liveProgress, setLiveProgress] = useState<StudioTeamStreamProgress | null>(null);

  const [showNewModal, setShowNewModal] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPkg, setNewPkg] = useState("");
  const [newMinSdk, setNewMinSdk] = useState(24);
  const [newCompileSdk, setNewCompileSdk] = useState(36);

  const [newFilePath, setNewFilePath] = useState("");
  const [showNewFileRow, setShowNewFileRow] = useState(false);

  const [activeJob, setActiveJob] = useState<StudioBuildJob | null>(null);
  const [isBuilding, setIsBuilding] = useState(false);
  const [repairAttempts, setRepairAttempts] = useState<StudioRepairAttempt[]>([]);
  const [validationReport, setValidationReport] = useState<{
    valid: boolean;
    errors: string[];
    warnings: string[];
  } | null>(null);

  const [leftTab, setLeftTab] = useState<"files" | "snapshots" | "history">("files");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [isDownloadingApk, setIsDownloadingApk] = useState(false);
  const [isExportingZip, setIsExportingZip] = useState(false);

  const selectFile = (proj: StudioProject, targetPath?: string) => {
    const chosen =
      (targetPath && proj.files.find((f) => f.path === targetPath)) ||
      proj.files.find((f) => f.path.endsWith("MainActivity.kt")) ||
      proj.files[0];
    if (chosen) {
      setSelectedPath(chosen.path);
      setEditorContent(chosen.content);
      setDirty(false);
    } else {
      setSelectedPath("");
      setEditorContent("");
      setDirty(false);
    }
  };

  const refreshBuildCapabilities = async (targetBuildUrl = effectiveBuildUrl) => {
    try {
      const caps = await backendClient.fetchBuildCapabilities(targetBuildUrl);
      setCapabilities(caps);
    } catch (err) {
      setCapabilities({
        apkBuildReady: false,
        workerMode: usesDedicatedWorker ? "REMOTE_DOCKER_WORKER" : "LOCAL_TOOLCHAIN",
        executionTarget: targetBuildUrl,
        workerUrlConfigured: usesDedicatedWorker,
        workerReachable: false,
        androidSdkFound: false,
        sdkRoot: "/opt/android-sdk",
        gradleBin: "/opt/gradle/gradle-9.3.1/bin/gradle",
        gradleAvailable: false,
        javaAvailable: false,
        apksignerFound: false,
        gradleOffline: false,
        maxConcurrentBuilds: 0,
        buildTimeoutMs: 240_000,
        advisoryMessage:
          err instanceof Error
            ? `Unable to reach build worker (${targetBuildUrl}): ${err.message}`
            : `Unable to reach build worker (${targetBuildUrl}).`
      });
    }
  };

  const loadWorkspace = async (selectId?: string) => {
    setErrorMessage("");
    try {
      const [list, caps] = await Promise.all([
        backendClient.listStudioProjects(backendUrl),
        backendClient.fetchBuildCapabilities(effectiveBuildUrl).catch(() => null)
      ]);
      setProjects(list);
      if (caps) setCapabilities(caps);

      const targetId = selectId || activeProject?.projectId || list[0]?.projectId;
      if (targetId) {
        const full = await backendClient.getStudioProject(backendUrl, targetId);
        setActiveProject(full);
        selectFile(full, selectedPath);
        if (full.buildHistory[0]) {
          setRepairAttempts(full.buildHistory[0].repairAttempts || []);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load Studio projects.");
    }
  };

  useEffect(() => {
    setWorkerUrlDraft(buildWorkerUrl);
  }, [buildWorkerUrl]);

  useEffect(() => {
    void loadWorkspace();
  }, [backendUrl, effectiveBuildUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setErrorMessage("");
    try {
      const created = await backendClient.createStudioProject(backendUrl, {
        name: newName.trim(),
        packageName: newPkg.trim() || undefined,
        minSdk: newMinSdk,
        compileSdk: newCompileSdk,
        targetSdk: newCompileSdk
      });
      setActiveProject(created);
      selectFile(created);
      setProjects(await backendClient.listStudioProjects(backendUrl));
      setShowNewModal(false);
      setNewName("");
      setNewPkg("");
      setStatusMessage(`Created Android project '${created.name}' (${created.packageName}).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not create project.");
    }
  };

  const handleSelectProjectId = async (projectId: string) => {
    setErrorMessage("");
    try {
      const full = await backendClient.getStudioProject(backendUrl, projectId);
      setActiveProject(full);
      selectFile(full);
      setActiveJob(null);
      setValidationReport(null);
      setRepairAttempts(full.buildHistory[0]?.repairAttempts || []);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to switch project.");
    }
  };

  const handleSaveFile = async () => {
    if (!activeProject || !selectedPath) return;
    setErrorMessage("");
    try {
      const updated = await backendClient.upsertStudioFile(
        backendUrl,
        activeProject.projectId,
        selectedPath,
        editorContent
      );
      setActiveProject(updated);
      setDirty(false);
      setStatusMessage(`Saved ${selectedPath}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save file.");
    }
  };

  const handleAddNewFile = async () => {
    if (!activeProject || !newFilePath.trim()) return;
    setErrorMessage("");
    try {
      const clean = newFilePath.trim();
      const updated = await backendClient.upsertStudioFile(
        backendUrl,
        activeProject.projectId,
        clean,
        clean.endsWith(".kt") ? `package ${activeProject.packageName}\n\n` : ""
      );
      setActiveProject(updated);
      selectFile(updated, clean);
      setShowNewFileRow(false);
      setNewFilePath("");
      setStatusMessage(`Added ${clean}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to create file.");
    }
  };

  const handleDeleteFile = async (filePath: string) => {
    if (!activeProject) return;
    setErrorMessage("");
    try {
      const updated = await backendClient.deleteStudioFile(
        backendUrl,
        activeProject.projectId,
        filePath
      );
      setActiveProject(updated);
      selectFile(updated);
      setStatusMessage(`Deleted ${filePath}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to delete file.");
    }
  };

  const handleRunMultiAiTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptInput.trim()) return;
    setErrorMessage("");
    setStatusMessage("");
    setIsGenerating(true);
    setLiveProgress({
      stage: "PLANNING",
      mode: promptMode,
      activeRole: "AI Architect",
      message: "Preparing Multi-AI Android engineering workflow...",
      roles: []
    });

    try {
      let targetProject = activeProject;
      if (!targetProject) {
        const autoName = promptInput.trim().split(/\s+/).slice(0, 3).join(" ") || "MYRAA App";
        targetProject = await backendClient.createStudioProject(backendUrl, { name: autoName });
        setActiveProject(targetProject);
      }

      const result = await backendClient.streamStudioGenerate(backendUrl, targetProject.projectId, {
        prompt: promptInput.trim(),
        mode: promptMode,
        onProgress: (p) => setLiveProgress(p)
      });

      setActiveProject(result.project);
      selectFile(result.project, selectedPath);
      setProjects(await backendClient.listStudioProjects(backendUrl));
      setValidationReport({
        valid: result.integrationReport.valid,
        errors: result.integrationReport.errors,
        warnings: result.integrationReport.warnings
      });
      setPromptInput("");
      setStatusMessage(
        `Multi-AI integration complete (${result.integrationReport.changelog.length} file changes saved in snapshot v${result.snapshot.versionNumber}).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Multi-AI generation failed.");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleValidateProject = async () => {
    if (!activeProject) return;
    setErrorMessage("");
    try {
      const rep = await backendClient.validateStudioProject(backendUrl, activeProject.projectId);
      setValidationReport(rep);
      setStatusMessage(rep.valid ? "Static check passed with zero errors." : `Found ${rep.errors.length} static issue(s).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Static validation failed.");
    }
  };

  const handleManualSnapshot = async () => {
    if (!activeProject) return;
    setErrorMessage("");
    try {
      const res = await backendClient.createStudioSnapshot(
        backendUrl,
        activeProject.projectId,
        `Manual snapshot (${activeProject.files.length} files)`
      );
      setActiveProject(res.project);
      setStatusMessage(`Created snapshot v${res.snapshot.versionNumber}.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not save snapshot.");
    }
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    if (!activeProject) return;
    setErrorMessage("");
    try {
      const res = await backendClient.restoreStudioSnapshot(
        backendUrl,
        activeProject.projectId,
        snapshotId
      );
      setActiveProject(res.project);
      selectFile(res.project);
      setStatusMessage(`Restored snapshot (backup saved automatically).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to restore snapshot.");
    }
  };

  const handleBuildApk = async () => {
    if (!activeProject) return;
    setErrorMessage("");
    setIsBuilding(true);
    setRepairAttempts([]);
    try {
      let current = usesDedicatedWorker
        ? await backendClient.startDirectWorkerBuild(effectiveBuildUrl, {
            projectId: activeProject.projectId,
            buildType: "DEBUG",
            appName: activeProject.name,
            packageName: activeProject.packageName,
            versionName: activeProject.versionName,
            versionCode: activeProject.versionCode,
            files: activeProject.files.map((f) => ({ path: f.path, content: f.content }))
          })
        : await backendClient.startStudioBuild(backendUrl, activeProject.projectId, {
            buildType: "DEBUG"
          });
      setActiveJob(current);

      const deadline = Date.now() + 260_000;
      while (current.status !== "SUCCEEDED" && current.status !== "FAILED" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1400));
        current = await backendClient.pollBuildJob(effectiveBuildUrl, current.jobId);
        setActiveJob(current);
      }

      const synced = await backendClient.syncStudioBuildResult(
        backendUrl,
        activeProject.projectId,
        current.jobId,
        usesDedicatedWorker ? current : undefined
      );
      setActiveProject(synced.project);
      setStatusMessage(
        current.status === "SUCCEEDED"
          ? `Real Gradle APK build succeeded (${current.artifact?.fileName || "app-debug.apk"}).`
          : `Gradle build failed: ${current.errorSummary}`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "APK build dispatch failed.");
    } finally {
      setIsBuilding(false);
    }
  };

  const handleBuildAndRepair = async () => {
    if (!activeProject) return;
    setErrorMessage("");
    setIsBuilding(true);
    try {
      const outcome = await backendClient.buildAndRepairStudioProject(
        backendUrl,
        activeProject.projectId,
        { buildType: "DEBUG", maxRepairAttempts: 2 }
      );
      setActiveProject(outcome.project);
      setActiveJob(outcome.finalJob);
      setRepairAttempts(outcome.repairAttempts || []);
      selectFile(outcome.project, selectedPath);
      setStatusMessage(
        outcome.finalJob.status === "SUCCEEDED"
          ? `Build & Auto-Repair succeeded (${outcome.repairAttempts.length} repair attempt(s)).`
          : `Auto-repair finished with status ${outcome.finalJob.status}: ${outcome.finalJob.errorSummary}`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Auto-build & repair failed.");
    } finally {
      setIsBuilding(false);
    }
  };

  const handleDownloadBinary = async (downloadPath: string, fileName: string, kind: "apk" | "zip") => {
    if (kind === "apk") setIsDownloadingApk(true);
    else setIsExportingZip(true);
    setErrorMessage("");
    try {
      const targetHost = kind === "apk" ? effectiveBuildUrl : backendUrl;
      const res = await backendClient.downloadBinaryWithAuth(targetHost, downloadPath, fileName);
      const url = URL.createObjectURL(res.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = res.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(`Downloaded ${res.fileName}${res.sha256Header ? ` (SHA-256 verified)` : ""}.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : `Failed to download ${kind.toUpperCase()}.`);
    } finally {
      setIsDownloadingApk(false);
      setIsExportingZip(false);
    }
  };

  const handleApplyWorkerOverride = async () => {
    const clean = normalizeBackendUrl(workerUrlDraft);
    const errMsg = validateOptionalWorkerUrl(clean);
    if (errMsg) {
      setErrorMessage(errMsg);
      return;
    }
    setErrorMessage("");
    if (onSaveBuildWorkerUrl) {
      await onSaveBuildWorkerUrl(clean);
    }
    await refreshBuildCapabilities(clean || backendUrl);
    setStatusMessage(
      clean
        ? `Studio build target updated to Docker Worker: ${clean}`
        : `Cleared Docker Worker override — using Backend Server (${backendUrl}).`
    );
  };

  const latestBuildErrors =
    activeJob?.parsedErrors && activeJob.parsedErrors.length > 0
      ? activeJob.parsedErrors
      : activeProject?.buildHistory[0]?.parsedErrors || [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Studio Top Bar */}
      <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <Code2 size={20} color="var(--cyber-blue)" />
            <strong style={{ fontSize: "1.05rem" }}>MYRAA AI Studio — Android App Builder</strong>
            <select
              aria-label="Select Studio Android Project"
              className="select-control"
              style={{ width: "auto", minWidth: "220px", padding: "6px 12px" }}
              value={activeProject?.projectId || ""}
              onChange={(e) => void handleSelectProjectId(e.target.value)}
            >
              {projects.length === 0 && <option value="">No projects yet — create one</option>}
              {projects.map((p) => (
                <option key={p.projectId} value={p.projectId}>
                  {p.name} ({p.packageName})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn"
              onClick={() => setShowNewModal((v) => !v)}
              style={{ minHeight: "36px", padding: "6px 12px" }}
            >
              <Plus size={15} />
              <span>New Android App</span>
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn"
              onClick={() => void handleValidateProject()}
              disabled={!activeProject}
              style={{ minHeight: "36px", padding: "6px 12px" }}
            >
              <ShieldCheck size={15} />
              <span>Static Check</span>
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void handleManualSnapshot()}
              disabled={!activeProject}
              style={{ minHeight: "36px", padding: "6px 12px" }}
            >
              <History size={15} />
              <span>Snapshot</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleBuildApk()}
              disabled={!activeProject || isBuilding}
              style={{ minHeight: "36px", padding: "6px 14px" }}
            >
              <Play size={15} />
              <span>{isBuilding ? "Building..." : "Build Debug APK"}</span>
            </button>
            <button
              type="button"
              className="btn btn-teal"
              onClick={() => void handleBuildAndRepair()}
              disabled={!activeProject || isBuilding}
              style={{ minHeight: "36px", padding: "6px 14px" }}
            >
              <Wrench size={15} />
              <span>Build & Auto-Repair</span>
            </button>
          </div>
        </div>

        {/* Truthful Build Capabilities Status & Docker Worker Routing */}
        {capabilities && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "0.8rem" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span className={`badge ${capabilities.apkBuildReady ? "badge-teal" : "badge-amber"}`}>
                  {capabilities.apkBuildReady ? "GRADLE + ANDROID SDK READY" : "DOCKER BUILD WORKER REQUIRED FOR APK"}
                </span>
                <span style={{ color: "var(--text-secondary)" }}>
                  Target: <code className="inline-code">{capabilities.executionTarget && capabilities.executionTarget !== "local" ? capabilities.executionTarget : effectiveBuildUrl}</code> • SDK: <code className="inline-code">{capabilities.sdkRoot}</code>
                </span>
              </div>
              <span style={{ color: "var(--text-secondary)" }}>{capabilities.advisoryMessage}</span>
            </div>

            {onSaveBuildWorkerUrl && (
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <input
                  aria-label="Docker Build Worker HTTPS URL"
                  className="input-control"
                  style={{ flex: 1, minWidth: "240px", padding: "6px 10px", fontSize: "0.78rem" }}
                  placeholder="Optional Docker Build Worker URL (e.g. https://myraa-apk-build-worker.onrender.com)"
                  value={workerUrlDraft}
                  onChange={(e) => setWorkerUrlDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  style={{ minHeight: "32px", padding: "4px 10px", fontSize: "0.78rem" }}
                  onClick={() => void handleApplyWorkerOverride()}
                >
                  Apply Worker URL
                </button>
              </div>
            )}
          </div>
        )}

        {/* New Project Inline Drawer */}
        {showNewModal && (
          <form
            onSubmit={handleCreateProject}
            style={{
              borderTop: "1px solid var(--border-subtle)",
              paddingTop: "12px",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: "10px",
              alignItems: "end"
            }}
          >
            <label className="field-label">
              App Name
              <input
                className="input-control"
                placeholder="e.g.PulseChat"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              Package Name
              <input
                className="input-control"
                placeholder="com.myraa.pulsechat"
                value={newPkg}
                onChange={(e) => setNewPkg(e.target.value)}
              />
            </label>
            <label className="field-label">
              Min SDK
              <input
                type="number"
                className="input-control"
                min={21}
                max={35}
                value={newMinSdk}
                onChange={(e) => setNewMinSdk(Number(e.target.value))}
              />
            </label>
            <label className="field-label">
              Compile / Target SDK
              <input
                type="number"
                className="input-control"
                min={26}
                max={36}
                value={newCompileSdk}
                onChange={(e) => setNewCompileSdk(Number(e.target.value))}
              />
            </label>
            <button type="submit" className="btn btn-primary">
              Create Workspace
            </button>
          </form>
        )}

        {/* Natural Language App Creation & Incremental Prompt */}
        <form onSubmit={handleRunMultiAiTeam} style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <select
            aria-label="Generation Mode"
            className="select-control"
            style={{ width: "auto" }}
            value={promptMode}
            onChange={(e) => setPromptMode(e.target.value as "AUTO" | "CREATE" | "MODIFY")}
          >
            <option value="AUTO">Auto (Create / Modify)</option>
            <option value="CREATE">New App Spec + Code</option>
            <option value="MODIFY">Incremental Feature Update</option>
          </select>
          <input
            aria-label="Describe Android app or feature change"
            className="input-control"
            style={{ flex: 1, minWidth: "240px" }}
            placeholder='Describe an Android app or incremental change (e.g. "Add Google Sign-In and a profile screen")'
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            disabled={isGenerating}
          />
          <button type="submit" className="btn btn-primary" disabled={isGenerating || !promptInput.trim()}>
            <Sparkles size={16} />
            <span>{isGenerating ? "Multi-AI Building..." : "Run Multi-AI Team"}</span>
          </button>
        </form>

        {statusMessage && (
          <div style={{ color: "var(--electric-teal)", fontSize: "0.84rem", display: "flex", alignItems: "center", gap: "6px" }}>
            <CheckCircle2 size={15} />
            <span>{statusMessage}</span>
          </div>
        )}
        {errorMessage && (
          <div style={{ color: "var(--crimson-error)", fontSize: "0.84rem", display: "flex", alignItems: "center", gap: "6px" }}>
            <AlertTriangle size={15} />
            <span>{errorMessage}</span>
          </div>
        )}
      </div>

      {/* Multi-AI Team Collaboration Timeline */}
      <StudioTeamTimeline
        liveProgress={liveProgress}
        latestSession={activeProject?.teamLog[0] || null}
        isGenerating={isGenerating}
      />

      {/* Main 3-Column IDE Workspace */}
      {activeProject && (
        <div className="studio-ide-grid">
          {/* Left: File Explorer + Snapshots + Build History */}
          <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "10px", minHeight: "420px" }}>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                className={`btn ${leftTab === "files" ? "btn-primary" : ""}`}
                style={{ flex: 1, minHeight: "34px", padding: "4px 8px", fontSize: "0.78rem" }}
                onClick={() => setLeftTab("files")}
              >
                <FolderTree size={14} /> Files ({activeProject.files.length})
              </button>
              <button
                type="button"
                className={`btn ${leftTab === "snapshots" ? "btn-primary" : ""}`}
                style={{ flex: 1, minHeight: "34px", padding: "4px 8px", fontSize: "0.78rem" }}
                onClick={() => setLeftTab("snapshots")}
              >
                Snapshots ({activeProject.snapshots.length})
              </button>
              <button
                type="button"
                className={`btn ${leftTab === "history" ? "btn-primary" : ""}`}
                style={{ flex: 1, minHeight: "34px", padding: "4px 8px", fontSize: "0.78rem" }}
                onClick={() => setLeftTab("history")}
              >
                Builds ({activeProject.buildHistory.length})
              </button>
            </div>

            {leftTab === "files" && (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: "0.78rem", color: "var(--text-secondary)" }}>
                    SDK {activeProject.minSdk}–{activeProject.compileSdk} • Kotlin {activeProject.kotlinVersion}
                  </span>
                  <button
                    type="button"
                    className="btn btn-icon"
                    style={{ minHeight: "32px", minWidth: "32px", padding: "4px" }}
                    onClick={() => setShowNewFileRow((v) => !v)}
                    aria-label="New file in project"
                    title="New file"
                  >
                    <FilePlus2 size={15} />
                  </button>
                </div>

                {showNewFileRow && (
                  <div style={{ display: "flex", gap: "6px" }}>
                    <input
                      className="input-control"
                      style={{ padding: "6px 8px", fontSize: "0.8rem" }}
                      placeholder="app/src/main/java/.../Screen.kt"
                      value={newFilePath}
                      onChange={(e) => setNewFilePath(e.target.value)}
                    />
                    <button type="button" className="btn btn-primary" style={{ minHeight: "34px", padding: "4px 10px" }} onClick={() => void handleAddNewFile()}>
                      Add
                    </button>
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", gap: "4px", overflowY: "auto", maxHeight: "400px" }}>
                  {activeProject.files.map((file) => {
                    const isSelected = file.path === selectedPath;
                    return (
                      <div
                        key={file.path}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "4px",
                          background: isSelected ? "rgba(56, 189, 248, 0.16)" : "transparent",
                          border: `1px solid ${isSelected ? "var(--border-strong)" : "transparent"}`,
                          borderRadius: "8px",
                          padding: "4px 6px"
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPath(file.path);
                            setEditorContent(file.content);
                            setDirty(false);
                          }}
                          style={{
                            flex: 1,
                            background: "transparent",
                            border: "none",
                            textAlign: "left",
                            fontSize: "0.78rem",
                            color: isSelected ? "var(--text-primary)" : "var(--text-secondary)",
                            cursor: "pointer",
                            wordBreak: "break-all"
                          }}
                        >
                          {file.path}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteFile(file.path)}
                          aria-label={`Delete ${file.path}`}
                          style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--text-muted)" }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {leftTab === "snapshots" && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px", overflowY: "auto", maxHeight: "420px" }}>
                {activeProject.snapshots.map((snap) => (
                  <div
                    key={snap.snapshotId}
                    style={{
                      padding: "8px",
                      borderRadius: "10px",
                      border: "1px solid var(--border-subtle)",
                      background: "rgba(6, 7, 20, 0.55)",
                      fontSize: "0.78rem"
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong>v{snap.versionNumber}</strong>
                      <button
                        type="button"
                        className="btn"
                        style={{ minHeight: "28px", padding: "2px 8px", fontSize: "0.72rem" }}
                        onClick={() => void handleRestoreSnapshot(snap.snapshotId)}
                      >
                        <RotateCcw size={12} /> Restore
                      </button>
                    </div>
                    <div style={{ color: "var(--text-secondary)", marginTop: "4px" }}>{snap.summary}</div>
                    <div style={{ color: "var(--text-muted)", fontSize: "0.7rem", marginTop: "2px" }}>
                      {snap.createdBy} • {snap.files.length} files
                    </div>
                  </div>
                ))}
              </div>
            )}

            {leftTab === "history" && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px", overflowY: "auto", maxHeight: "420px" }}>
                {activeProject.buildHistory.length === 0 ? (
                  <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>No Gradle builds run yet.</span>
                ) : (
                  activeProject.buildHistory.map((b) => (
                    <div
                      key={b.jobId}
                      style={{
                        padding: "8px",
                        borderRadius: "10px",
                        border: "1px solid var(--border-subtle)",
                        fontSize: "0.78rem"
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong>{b.buildType}</strong>
                        <span className={`badge ${b.status === "SUCCEEDED" ? "badge-teal" : b.status === "FAILED" ? "badge-crimson" : "badge-blue"}`}>
                          {b.status}
                        </span>
                      </div>
                      <div style={{ color: "var(--text-muted)", fontSize: "0.72rem", marginTop: "4px" }}>
                        {b.jobId} • {Math.round((b.durationMs || 0) / 1000)}s
                      </div>
                      {b.errorSummary && (
                        <div style={{ color: "var(--crimson-error)", marginTop: "4px" }}>{b.errorSummary}</div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Center: Code Editor */}
          <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "10px", minHeight: "420px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <strong style={{ fontSize: "0.86rem", wordBreak: "break-all" }}>
                {selectedPath || "Select a file"}
                {dirty ? " *" : ""}
              </strong>
              <button
                type="button"
                className="btn btn-primary"
                style={{ minHeight: "34px", padding: "4px 12px" }}
                onClick={() => void handleSaveFile()}
                disabled={!selectedPath || !dirty}
              >
                <Save size={14} />
                <span>Save File</span>
              </button>
            </div>
            <textarea
              aria-label="Project source code editor"
              className="textarea-control studio-code-editor"
              value={editorContent}
              onChange={(e) => {
                setEditorContent(e.target.value);
                setDirty(true);
              }}
              spellCheck={false}
            />
          </div>

          {/* Right: Build Console, Error Viewer & Verified APK Download */}
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <StudioApkPanel
              project={activeProject}
              activeJob={activeJob}
              repairAttempts={repairAttempts}
              isDownloadingApk={isDownloadingApk}
              isExportingZip={isExportingZip}
              onDownloadApk={(dlPath, fn) => void handleDownloadBinary(dlPath, fn, "apk")}
              onExportSourceZip={() =>
                void handleDownloadBinary(
                  `/v1/studio/projects/${activeProject.projectId}/export`,
                  `${activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "app"}-source.zip`,
                  "zip"
                )
              }
            />

            {/* Validation / Parsed Gradle Error Viewer */}
            {(validationReport || latestBuildErrors.length > 0) && (
              <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <strong style={{ fontSize: "0.88rem", display: "flex", alignItems: "center", gap: "6px" }}>
                  <AlertTriangle size={16} color="var(--amber-signal)" />
                  Error & Validation Viewer
                </strong>
                {validationReport && validationReport.errors.map((errMsg, idx) => (
                  <div key={idx} style={{ fontSize: "0.78rem", color: "var(--crimson-error)" }}>
                    • {errMsg}
                  </div>
                ))}
                {validationReport && validationReport.warnings.map((warn, idx) => (
                  <div key={idx} style={{ fontSize: "0.78rem", color: "var(--amber-signal)" }}>
                    • {warn}
                  </div>
                ))}
                {latestBuildErrors.map((err, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: "8px",
                      borderRadius: "8px",
                      background: "rgba(251, 113, 133, 0.1)",
                      border: "1px solid rgba(251, 113, 133, 0.35)",
                      fontSize: "0.78rem"
                    }}
                  >
                    <strong>
                      {err.file}:{err.line}
                    </strong>{" "}
                    <span className="badge badge-crimson" style={{ padding: "1px 6px", fontSize: "0.68rem" }}>
                      {err.tool}
                    </span>
                    <div style={{ marginTop: "4px", color: "var(--text-primary)" }}>{err.message}</div>
                  </div>
                ))}
              </div>
            )}

            {/* Build Console */}
            <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong style={{ fontSize: "0.88rem", display: "flex", alignItems: "center", gap: "6px" }}>
                  <Terminal size={16} color="var(--cyber-blue)" />
                  Gradle Build Console
                </strong>
                {activeJob && (
                  <span
                    className={`badge ${
                      activeJob.status === "SUCCEEDED"
                        ? "badge-teal"
                        : activeJob.status === "FAILED"
                        ? "badge-crimson"
                        : "badge-blue"
                    }`}
                  >
                    {isBuilding && <RefreshCw size={12} className="spin-icon" />}
                    {activeJob.status}
                  </span>
                )}
              </div>
              <pre className="studio-console-log">
                {activeJob?.logs || "Build logs will stream here when a Gradle build starts."}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
