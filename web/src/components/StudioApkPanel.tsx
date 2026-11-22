import { CheckCircle2, Download, FileArchive, PackageCheck, ShieldAlert } from "lucide-react";
import type { StudioBuildJob, StudioProject, StudioRepairAttempt } from "../types/myraa";

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface StudioApkPanelProps {
  project: StudioProject;
  activeJob: StudioBuildJob | null;
  repairAttempts: StudioRepairAttempt[];
  isDownloadingApk: boolean;
  isExportingZip: boolean;
  onDownloadApk: (downloadPath: string, fileName: string) => void;
  onExportSourceZip: () => void;
}

export function StudioApkPanel({
  project,
  activeJob,
  repairAttempts,
  isDownloadingApk,
  isExportingZip,
  onDownloadApk,
  onExportSourceZip
}: StudioApkPanelProps) {
  const latestSucceeded =
    activeJob?.status === "SUCCEEDED" && activeJob.artifact
      ? activeJob
      : project.buildHistory.find((b) => b.status === "SUCCEEDED" && b.artifact?.apkVerified) || null;

  const artifact = latestSucceeded?.artifact || null;
  const isVerifiedDownloadable = Boolean(
    artifact && artifact.apkVerified && artifact.sizeBytes > 0 && artifact.downloadPath
  );

  return (
    <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <PackageCheck size={18} color="var(--electric-teal)" />
          <strong style={{ fontSize: "0.95rem" }}>APK Artifact & Project Export</strong>
        </div>
        <button
          type="button"
          className="btn"
          onClick={onExportSourceZip}
          disabled={isExportingZip}
          style={{ minHeight: "36px", padding: "6px 12px" }}
        >
          <FileArchive size={15} />
          <span>{isExportingZip ? "Packaging ZIP..." : "Download Source ZIP"}</span>
        </button>
      </div>

      {isVerifiedDownloadable && artifact ? (
        <div
          style={{
            background: "rgba(45, 212, 191, 0.08)",
            border: "1px solid rgba(45, 212, 191, 0.35)",
            borderRadius: "12px",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px"
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span className="badge badge-teal">
              <CheckCircle2 size={13} />
              VERIFIED APK READY
            </span>
            <span style={{ fontSize: "0.78rem", color: "var(--text-secondary)" }}>
              {artifact.signatureVerified ? "apksigner verified" : "ZIP + Manifest + DEX verified"}
            </span>
          </div>

          <div className="studio-meta-grid">
            <div><span>Application</span><strong>{project.name}</strong></div>
            <div><span>Package</span><strong>{project.packageName}</strong></div>
            <div><span>Version</span><strong>{project.versionName} ({project.versionCode})</strong></div>
            <div><span>Build Type</span><strong>{artifact.buildType}</strong></div>
            <div><span>APK Size</span><strong>{formatBytes(artifact.sizeBytes)}</strong></div>
            <div>
              <span>Built At</span>
              <strong>
                {new Date(
                  ("createdAtEpochMs" in (latestSucceeded || {})
                    ? (latestSucceeded as StudioBuildJob).createdAtEpochMs
                    : project.buildHistory.find((b) => b.jobId === artifact.jobId)?.recordedAtEpochMs) ||
                    Date.now()
                ).toLocaleTimeString()}
              </strong>
            </div>
          </div>

          <div style={{ fontSize: "0.75rem", color: "var(--text-secondary)", wordBreak: "break-all" }}>
            <strong>SHA-256:</strong> <code className="inline-code">{artifact.sha256}</code>
          </div>

          <button
            type="button"
            className="btn btn-teal"
            disabled={isDownloadingApk}
            onClick={() => onDownloadApk(artifact.downloadPath, artifact.fileName)}
          >
            <Download size={16} />
            <span>{isDownloadingApk ? "Downloading Verified APK..." : `Download ${artifact.fileName}`}</span>
          </button>
        </div>
      ) : (
        <div
          style={{
            background: "rgba(56, 189, 248, 0.06)",
            border: "1px solid var(--border-subtle)",
            borderRadius: "12px",
            padding: "12px",
            display: "flex",
            alignItems: "center",
            gap: "10px",
            fontSize: "0.84rem",
            color: "var(--text-secondary)"
          }}
        >
          <ShieldAlert size={18} color="var(--amber-signal)" style={{ flexShrink: 0 }} />
          <span>
            No verified APK generated yet for this project. Run <strong>Build Debug APK</strong> or{" "}
            <strong>Build & Auto-Repair</strong> to compile a real signed APK binary.
          </span>
        </div>
      )}

      {repairAttempts.length > 0 && (
        <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", borderTop: "1px solid var(--border-subtle)", paddingTop: "8px" }}>
          <strong>Auto-Repair History:</strong>
          <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
            {repairAttempts.map((att) => (
              <li key={att.attempt}>
                Attempt #{att.attempt} ({att.providerId || "Build Fixer"}): {att.rebuildStatus || att.status} —{" "}
                {att.summary || att.error || "Patch applied"}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
