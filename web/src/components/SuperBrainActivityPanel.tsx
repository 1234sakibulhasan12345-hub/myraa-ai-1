import { useState } from "react";
import { Activity, ChevronDown, ChevronUp, Cpu, GitBranch, ShieldCheck } from "lucide-react";
import type { SuperBrainActivity } from "../types/myraa";

interface SuperBrainActivityPanelProps {
  activity: SuperBrainActivity;
  defaultExpanded?: boolean;
}

function badgeClassForStatus(status: SuperBrainActivity["status"]): string {
  switch (status) {
    case "Completed":
      return "badge-teal";
    case "Failed":
      return "badge-crimson";
    case "Reviewing":
    case "Synthesizing":
      return "badge-purple";
    case "Consulting AI":
    case "Routing":
    case "Analyzing":
      return "badge-blue";
    default:
      return "badge-amber";
  }
}

export function SuperBrainActivityPanel({
  activity,
  defaultExpanded = false
}: SuperBrainActivityPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const summary = activity.collaborationSummary;
  const modelsCount = summary?.modelsConsulted?.length || activity.specialists?.filter((s) => s.status === "SUCCESS").length || 0;

  return (
    <div
      style={{
        marginBottom: "10px",
        borderRadius: "12px",
        border: "1px solid var(--border-subtle)",
        background: "rgba(6, 7, 20, 0.58)",
        overflow: "hidden"
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          padding: "8px 12px",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          textAlign: "left",
          flexWrap: "wrap"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <Activity size={14} style={{ color: "var(--cyber-blue)" }} />
          <strong style={{ fontSize: "0.78rem", letterSpacing: "0.04em" }}>
            MYRAA SUPER BRAIN
          </strong>
          <span className={`badge ${badgeClassForStatus(activity.status)}`}>
            {activity.status}
          </span>
          <span style={{ fontSize: "0.76rem", color: "var(--text-secondary)" }}>
            {activity.taskClassification?.taskLabel || "Orchestrating"}
            {modelsCount > 0 ? ` • ${modelsCount} model${modelsCount === 1 ? "" : "s"}` : ""}
            {activity.crossReview?.completed ? " • Cross-reviewed" : ""}
            {activity.fallbackStatus?.triggered ? " • Failover used" : ""}
          </span>
        </div>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "0.74rem", color: "var(--text-secondary)" }}>
          <span>{expanded ? "Hide Trace" : "Details"}</span>
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </span>
      </button>

      {expanded && (
        <div
          style={{
            borderTop: "1px solid var(--border-subtle)",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            fontSize: "0.8rem"
          }}
        >
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "8px" }}>
            <div>
              <span style={{ color: "var(--text-muted)" }}>Task Classification</span>
              <div>
                <strong>{activity.taskClassification?.taskLabel || "—"}</strong>{" "}
                {activity.taskClassification?.complexity && (
                  <span className="badge badge-blue" style={{ marginLeft: "4px", fontSize: "0.68rem" }}>
                    {activity.taskClassification.complexity}
                  </span>
                )}
              </div>
            </div>

            <div>
              <span style={{ color: "var(--text-muted)" }}>Master AI Routing ({activity.modeUsed})</span>
              <div>
                {activity.selectedModel ? (
                  <span>
                    <Cpu size={12} style={{ verticalAlign: "middle", marginRight: "4px" }} />
                    <code>{activity.selectedModel.providerId}</code> •{" "}
                    <code>{activity.selectedModel.modelId}</code>
                  </span>
                ) : (
                  <span>Pending route</span>
                )}
              </div>
            </div>

            <div>
              <span style={{ color: "var(--text-muted)" }}>Fallback Status</span>
              <div>
                {activity.fallbackStatus?.triggered ? (
                  <span className="badge badge-amber" style={{ fontSize: "0.68rem" }}>
                    Failover: {activity.fallbackStatus.reason}
                  </span>
                ) : (
                  <span>Primary route healthy</span>
                )}
              </div>
            </div>
          </div>

          {activity.routingDecision?.reason && (
            <div style={{ color: "var(--text-secondary)" }}>
              <strong>Routing Note:</strong> {activity.routingDecision.reason}
            </div>
          )}

          {activity.specialists && activity.specialists.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ color: "var(--text-muted)" }}>
                <GitBranch size={12} style={{ verticalAlign: "middle", marginRight: "4px" }} />
                Specialist AI Participation
              </span>
              {activity.specialists.map((spec, idx) => (
                <div
                  key={`${spec.providerId}-${spec.modelId}-${idx}`}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                    padding: "6px 8px",
                    borderRadius: "8px",
                    background: "rgba(19, 24, 56, 0.7)",
                    flexWrap: "wrap"
                  }}
                >
                  <div>
                    <strong>{spec.role}</strong> — <code>{spec.providerId}:{spec.modelId}</code>
                    <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)" }}>{spec.task}</div>
                  </div>
                  <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                    {spec.fallbackUsed && (
                      <span className="badge badge-amber" style={{ fontSize: "0.66rem" }}>FALLBACK</span>
                    )}
                    <span className={`badge ${spec.status === "SUCCESS" ? "badge-teal" : "badge-crimson"}`} style={{ fontSize: "0.66rem" }}>
                      {spec.status} {spec.latencyMs > 0 ? `• ${spec.latencyMs}ms` : ""}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px",
              paddingTop: "6px",
              borderTop: "1px dashed var(--border-subtle)",
              color: "var(--text-secondary)",
              fontSize: "0.76rem"
            }}
          >
            <span>
              <ShieldCheck size={12} style={{ verticalAlign: "middle", marginRight: "4px" }} />
              Cross-Review: <strong>{activity.crossReview?.completed ? "Completed" : "Not required"}</strong>
            </span>
            <span>
              Disagreement Detected:{" "}
              <strong>{summary?.disagreementDetected ? "Yes (Reconciled)" : "No"}</strong>
            </span>
            {summary?.deduplicated && (
              <span className="badge badge-purple" style={{ fontSize: "0.66rem" }}>
                DEDUPLICATED CACHE HIT
              </span>
            )}
            {summary?.totalLatencyMs > 0 && (
              <span>Total Latency: <strong>{summary.totalLatencyMs}ms</strong></span>
            )}
          </div>

          {activity.crossReview?.completed && activity.crossReview.reviewSummary && (
            <div style={{ color: "var(--text-secondary)", fontSize: "0.76rem" }}>
              <strong>Review Finding ({activity.crossReview.reviewerModelId}):</strong>{" "}
              {activity.crossReview.reviewSummary}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
