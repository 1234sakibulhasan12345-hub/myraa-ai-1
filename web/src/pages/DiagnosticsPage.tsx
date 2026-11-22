import { useState } from "react";
import { Activity, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { backendClient, BackendApiError } from "../services/backendClient";
import { ensureFirebaseInitialized } from "../services/firebaseClient";
import type {
  AppCheckRegistrarStatus,
  BackendHealthInfo,
  SuperBrainDiagnosticsReport,
  SuperBrainDiagnosticState,
  VaultDiagnosticsInfo
} from "../types/myraa";

interface DiagnosticsPageProps {
  backendUrl: string;
  health: BackendHealthInfo | null;
  vaultDiagnostics: VaultDiagnosticsInfo | null;
  brainDiagnostics?: SuperBrainDiagnosticsReport | null;
  onHealthUpdated: (health: BackendHealthInfo | null) => void;
  onBrainDiagnosticsUpdated?: (report: SuperBrainDiagnosticsReport | null) => void;
}

function diagnosticBadgeClass(state: SuperBrainDiagnosticState | string): string {
  switch (state) {
    case "WORKING":
      return "badge-teal";
    case "CONNECTED":
    case "CONFIGURED":
      return "badge-blue";
    case "DEGRADED":
      return "badge-amber";
    case "FAILED":
      return "badge-crimson";
    default:
      return "badge-amber";
  }
}

export function DiagnosticsPage({
  backendUrl,
  health,
  vaultDiagnostics,
  brainDiagnostics = null,
  onHealthUpdated,
  onBrainDiagnosticsUpdated
}: DiagnosticsPageProps) {
  const [running, setRunning] = useState(false);
  const [registrarStatus, setRegistrarStatus] = useState<
    (AppCheckRegistrarStatus & { tokenRefreshedOnRetry: boolean }) | null
  >(null);
  const [lastVaultInfo, setLastVaultInfo] = useState<VaultDiagnosticsInfo | null>(
    vaultDiagnostics
  );
  const [localBrainDiag, setLocalBrainDiag] = useState<SuperBrainDiagnosticsReport | null>(
    brainDiagnostics
  );
  const [diagnosticError, setDiagnosticError] = useState("");
  const [checkedAtMs, setCheckedAtMs] = useState<number | null>(null);

  const firebaseDiag = ensureFirebaseInitialized().diagnostics;
  const effectiveBrainDiag = brainDiagnostics || localBrainDiag;

  const runFullDiagnostics = async () => {
    setRunning(true);
    setDiagnosticError("");
    try {
      const h = await backendClient.checkHealth(backendUrl);
      onHealthUpdated(h);
      const [reg, keysRes, brainRes] = await Promise.all([
        backendClient.fetchRegistrarStatus(backendUrl),
        backendClient.fetchProviderKeysSummary(backendUrl),
        backendClient.fetchBrainDiagnostics(backendUrl, { liveProbe: true }).catch(() => null)
      ]);
      setRegistrarStatus(reg);
      if (keysRes.vaultStatus) {
        setLastVaultInfo(keysRes.vaultStatus);
      }
      if (brainRes) {
        setLocalBrainDiag(brainRes);
        onBrainDiagnosticsUpdated?.(brainRes);
      }
      setCheckedAtMs(Date.now());
    } catch (err) {
      const msg =
        err instanceof BackendApiError
          ? `${err.errorCategory} (HTTP ${err.httpStatus}): ${err.message}`
          : err instanceof Error
          ? err.message
          : "Diagnostics run failed.";
      setDiagnosticError(msg);
      if (err instanceof BackendApiError && err.errorCategory === "NETWORK_ERROR") {
        onHealthUpdated(null);
      }
    } finally {
      setRunning(false);
    }
  };

  const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <section className="glass-card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <div>
          <h2 style={{ margin: 0 }}>Backend, Auth & App Check Diagnostics</h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: "0.86rem" }}>
            Truthful runtime verification of Firebase Auth JWT forwarding, Web App Check attestation, CORS allowlist, and Render backend health.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={runFullDiagnostics} disabled={running}>
          <RefreshCw size={16} />
          <span>{running ? "Running Probes..." : "Run Live Diagnostics"}</span>
        </button>
      </section>

      {diagnosticError && (
        <div className="glass-card" style={{ borderColor: "rgba(251, 113, 133, 0.5)" }}>
          <span className="badge badge-crimson">{diagnosticError}</span>
        </div>
      )}

      <section className="grid-cards">
        <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>1. Render Backend `/health`</strong>
            <Activity size={18} style={{ color: "var(--cyber-blue)" }} />
          </div>
          <span className={`badge ${health ? "badge-teal" : "badge-crimson"}`}>
            {health ? `OK • ${health.latencyMs}ms` : "UNREACHABLE / CORS BLOCKED"}
          </span>
          <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)" }}>
            URL: <code>{backendUrl}</code>
            <br />
            Service: <code>{health?.service || "unknown"}</code>
            <br />
            CORS allowlist entries:{" "}
            <code>{health?.corsAllowlistCount ?? "check ALLOWED_WEB_ORIGINS"}</code>
          </div>
        </div>

        <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>2. Firebase Web SDK & App Check</strong>
            {firebaseDiag.appCheckEnabled ? (
              <ShieldCheck size={18} style={{ color: "var(--electric-teal)" }} />
            ) : (
              <ShieldAlert size={18} style={{ color: "var(--amber-signal)" }} />
            )}
          </div>
          <span className={`badge ${firebaseDiag.configured ? "badge-teal" : "badge-amber"}`}>
            {firebaseDiag.configured ? "FIREBASE WEB CONFIGURED" : "NEEDS WEB APP CONFIG"}
          </span>
          <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)" }}>
            Project: <code>{firebaseDiag.projectId}</code>
            <br />
            Named DB: <code>{firebaseDiag.databaseId}</code>
            <br />
            App Check: <code>{firebaseDiag.appCheckProvider}</code>
            <br />
            Status: {firebaseDiag.appCheckLastStatus}
          </div>
        </div>

        <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <strong>3. Authenticated Registrar Status</strong>
          <span className={`badge ${registrarStatus?.configured ? "badge-teal" : "badge-blue"}`}>
            {registrarStatus
              ? registrarStatus.configured
                ? `CONFIGURED (${registrarStatus.credentialMode})`
                : "NOT CONFIGURED"
              : "RUN PROBE TO INSPECT"}
          </span>
          <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)" }}>
            {registrarStatus ? (
              <>
                Android Pkg: <code>{registrarStatus.androidPackage}</code>
                <br />
                Reason: {registrarStatus.reason}
                <br />
                ID Token Refreshed on 401 Retry:{" "}
                <code>{registrarStatus.tokenRefreshedOnRetry ? "YES" : "NO"}</code>
              </>
            ) : (
              "Click Run Live Diagnostics to verify Authorization: Bearer <Firebase ID Token> with automatic expired-token retry."
            )}
          </div>
        </div>

        <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <strong>4. Encrypted Key Vault Status</strong>
          <span
            className={`badge ${
              lastVaultInfo?.persistentMasterKey ? "badge-teal" : "badge-amber"
            }`}
          >
            {lastVaultInfo
              ? lastVaultInfo.persistentMasterKey
                ? `PERSISTENT (${lastVaultInfo.masterKeySource})`
                : `EPHEMERAL (${lastVaultInfo.masterKeySource})`
              : "RUN PROBE TO INSPECT"}
          </span>
          <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)" }}>
            Vault Directory Configured: <code>{String(lastVaultInfo?.vaultDirConfigured ?? false)}</code>
            <br />
            {checkedAtMs && `Last checked: ${new Date(checkedAtMs).toLocaleTimeString()}`}
          </div>
        </div>
      </section>

      {effectiveBrainDiag && (
        <section className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
            <h3 style={{ margin: 0 }}>MYRAA Super Brain Subsystem Verification</h3>
            <span className={`badge ${effectiveBrainDiag.summary.multiAiReady ? "badge-teal" : "badge-amber"}`}>
              {effectiveBrainDiag.summary.multiAiReady
                ? `MULTI-AI READY (${effectiveBrainDiag.summary.availableFreeProvidersCount} FREE PROVIDERS)`
                : `SINGLE-AI / DEGRADED (${effectiveBrainDiag.summary.availableFreeProvidersCount} READY)`}
            </span>
          </div>

          <div className="grid-cards">
            {effectiveBrainDiag.subsystems.map((sub) => (
              <div
                key={sub.id}
                style={{
                  padding: "10px 12px",
                  borderRadius: "10px",
                  background: "rgba(6, 7, 20, 0.58)",
                  border: "1px solid var(--border-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px"
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                  <strong style={{ fontSize: "0.84rem" }}>{sub.label}</strong>
                  <span className={`badge ${diagnosticBadgeClass(sub.status)}`} style={{ fontSize: "0.68rem" }}>
                    {sub.status}
                  </span>
                </div>
                <span style={{ fontSize: "0.78rem", color: "var(--text-secondary)" }}>
                  {sub.detail}
                </span>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <strong style={{ fontSize: "0.86rem" }}>Provider Health & Verification Matrix</strong>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "8px" }}>
              {effectiveBrainDiag.providers.map((prov) => (
                <div
                  key={prov.providerId}
                  style={{
                    padding: "8px 10px",
                    borderRadius: "8px",
                    background: "rgba(19, 24, 56, 0.72)",
                    border: "1px solid var(--border-subtle)",
                    fontSize: "0.76rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px"
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                    <strong>{prov.displayName}</strong>
                    <span className={`badge ${diagnosticBadgeClass(prov.diagnosticState)}`} style={{ fontSize: "0.64rem" }}>
                      {prov.diagnosticState}
                    </span>
                  </div>
                  <span style={{ color: "var(--text-secondary)" }}>
                    {prov.freeEligible ? "Free Tier" : "Paid Tier"} • Circuit: <code>{prov.circuitState}</code>
                    {prov.latencyEmaMs ? ` • ${prov.latencyEmaMs}ms` : ""}
                  </span>
                  {prov.lastErrorMessage && (
                    <span style={{ color: "var(--crimson-error)" }}>{prov.lastErrorMessage}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      <section className="glass-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        <h3 style={{ margin: 0 }}>Browser Origin & CORS Checklist</h3>
        <p style={{ margin: 0, fontSize: "0.86rem", color: "var(--text-secondary)" }}>
          If your browser reports a network or CORS error against <code>{backendUrl}</code>, add your exact website origin below to the Render backend environment variable <code>ALLOWED_WEB_ORIGINS</code>:
        </p>
        <code style={{ padding: "8px 12px", borderRadius: "10px", background: "rgba(6, 7, 20, 0.7)" }}>
          ALLOWED_WEB_ORIGINS={currentOrigin || "https://your-myraa-web.onrender.com"}
        </code>
      </section>
    </div>
  );
}
