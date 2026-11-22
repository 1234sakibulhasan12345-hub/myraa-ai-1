import { CheckCircle2, Cpu, Loader2, ShieldCheck } from "lucide-react";
import type { StudioTeamSession, StudioTeamStreamProgress } from "../types/myraa";

const ALL_7_ROLES = [
  { id: "ai_architect", label: "AI Architect" },
  { id: "ui_developer", label: "UI Developer" },
  { id: "android_developer", label: "Android Developer" },
  { id: "backend_developer", label: "Backend Developer" },
  { id: "security_reviewer", label: "Security Reviewer" },
  { id: "code_reviewer", label: "Code Reviewer" },
  { id: "build_fixer", label: "Build Fixer" }
];

interface StudioTeamTimelineProps {
  liveProgress: StudioTeamStreamProgress | null;
  latestSession: StudioTeamSession | null;
  isGenerating: boolean;
}

export function StudioTeamTimeline({
  liveProgress,
  latestSession,
  isGenerating
}: StudioTeamTimelineProps) {
  const rolesCompleted = liveProgress?.roles || latestSession?.roles || [];
  const activeRoleLabel = liveProgress?.activeRole || null;

  return (
    <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Cpu size={18} color="var(--cyber-blue)" />
          <strong style={{ fontSize: "0.95rem" }}>Multi-AI Development Team (Free-First)</strong>
        </div>
        <span className={`badge ${isGenerating ? "badge-purple" : latestSession ? "badge-teal" : "badge-blue"}`}>
          {isGenerating
            ? liveProgress?.stage || "RUNNING"
            : latestSession
            ? latestSession.mode
            : "STANDBY"}
        </span>
      </div>

      {liveProgress?.message && isGenerating && (
        <div style={{ fontSize: "0.84rem", color: "var(--cyber-blue)", display: "flex", alignItems: "center", gap: "8px" }}>
          <Loader2 size={15} className="spin-icon" />
          <span>{liveProgress.message}</span>
        </div>
      )}

      <div className="studio-role-grid">
        {ALL_7_ROLES.map((role) => {
          const trace = rolesCompleted.find((r) => r.roleId === role.id);
          const isActive = Boolean(isGenerating && activeRoleLabel?.includes(role.label));
          return (
            <div
              key={role.id}
              className={`studio-role-chip ${trace ? "done" : isActive ? "active" : ""}`}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                <strong style={{ fontSize: "0.8rem" }}>{role.label}</strong>
                {trace ? (
                  <CheckCircle2 size={14} color="var(--electric-teal)" />
                ) : isActive ? (
                  <Loader2 size={14} color="var(--cyber-blue)" className="spin-icon" />
                ) : (
                  <ShieldCheck size={14} color="var(--text-muted)" />
                )}
              </div>
              <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)", marginTop: "4px" }}>
                {trace ? `${trace.providerId} • ${trace.modelId}` : isActive ? "Working..." : "Ready"}
              </div>
              {trace && (
                <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "2px" }}>
                  {trace.latencyMs}ms
                  {trace.filesProduced && trace.filesProduced.length > 0
                    ? ` • ${trace.filesProduced.length} file(s)`
                    : ""}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {latestSession && latestSession.changelog.length > 0 && (
        <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", borderTop: "1px solid var(--border-subtle)", paddingTop: "8px" }}>
          <strong>Integration Changelog:</strong>{" "}
          <span>{latestSession.changelog.slice(0, 6).join(", ")}</span>
          {latestSession.changelog.length > 6 ? ` (+${latestSession.changelog.length - 6} more)` : ""}
        </div>
      )}
    </div>
  );
}
