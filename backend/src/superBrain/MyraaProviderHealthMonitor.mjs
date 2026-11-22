export const DIAGNOSTIC_STATES = {
  CONFIGURED: "CONFIGURED",
  CONNECTED: "CONNECTED",
  WORKING: "WORKING",
  DEGRADED: "DEGRADED",
  FAILED: "FAILED",
  NOT_CONFIGURED: "NOT CONFIGURED"
};

export class MyraaProviderHealthMonitor {
  constructor(options = {}) {
    this.circuitFailureThreshold = Number(options.circuitFailureThreshold || 3);
    this.circuitCooldownMs = Number(options.circuitCooldownMs || 60_000);
    this.defaultRateLimitCooldownMs = Number(options.defaultRateLimitCooldownMs || 45_000);
    this.nowFn = options.nowFn || (() => Date.now());
    this.stats = new Map();
  }

  _ensure(providerId) {
    if (!this.stats.has(providerId)) {
      this.stats.set(providerId, {
        providerId,
        probedConnected: false,
        verifiedWorking: false,
        consecutiveFailures: 0,
        circuitOpenedAtMs: 0,
        rateLimitUntilMs: 0,
        lastErrorCode: "",
        lastErrorMessage: "",
        lastSuccessfulTestEpochMs: null,
        lastProbeEpochMs: null,
        latencyEmaMs: null,
        requestsCount: 0,
        successCount: 0,
        failureCount: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        discoveredModels: []
      });
    }
    return this.stats.get(providerId);
  }

  recordProbeResult(providerId, probeResult) {
    const s = this._ensure(providerId);
    const now = this.nowFn();
    s.lastProbeEpochMs = now;
    if (Array.isArray(probeResult?.models) && probeResult.models.length > 0) {
      s.discoveredModels = probeResult.models;
    }
    if (probeResult?.connected) {
      s.probedConnected = true;
      if (probeResult.statusCode === "CONNECTED_LIVE") {
        s.verifiedWorking = true;
        s.lastSuccessfulTestEpochMs = now;
      }
      s.consecutiveFailures = 0;
      s.circuitOpenedAtMs = 0;
      s.rateLimitUntilMs = 0;
      s.lastErrorCode = "";
      s.lastErrorMessage = "";
      if (typeof probeResult.latencyMs === "number" && probeResult.latencyMs > 0) {
        s.latencyEmaMs = s.latencyEmaMs == null
          ? probeResult.latencyMs
          : Math.round(s.latencyEmaMs * 0.65 + probeResult.latencyMs * 0.35);
      }
    } else {
      s.probedConnected = false;
      s.verifiedWorking = false;
      s.lastErrorCode = String(probeResult?.statusCode || "FAILED");
      s.lastErrorMessage = String(probeResult?.message || "");
      if (s.lastErrorCode === "RATE_LIMITED" || s.lastErrorCode === "QUOTA_EXPIRED") {
        s.rateLimitUntilMs = now + this.defaultRateLimitCooldownMs;
      }
    }
  }

  recordInvocationSuccess(providerId, { latencyMs = 0, promptTokens = 0, completionTokens = 0 } = {}) {
    const s = this._ensure(providerId);
    const now = this.nowFn();
    s.requestsCount += 1;
    s.successCount += 1;
    s.probedConnected = true;
    s.verifiedWorking = true;
    s.consecutiveFailures = 0;
    s.circuitOpenedAtMs = 0;
    s.rateLimitUntilMs = 0;
    s.lastErrorCode = "";
    s.lastErrorMessage = "";
    s.lastSuccessfulTestEpochMs = now;
    s.totalPromptTokens += Math.max(0, Number(promptTokens || 0));
    s.totalCompletionTokens += Math.max(0, Number(completionTokens || 0));
    if (latencyMs > 0) {
      s.latencyEmaMs = s.latencyEmaMs == null
        ? Math.round(latencyMs)
        : Math.round(s.latencyEmaMs * 0.6 + latencyMs * 0.4);
    }
  }

  recordInvocationFailure(providerId, { errorCode = "PROVIDER_ERROR", message = "", retryAfterMs = 0 } = {}) {
    const s = this._ensure(providerId);
    const now = this.nowFn();
    s.requestsCount += 1;
    s.failureCount += 1;
    s.consecutiveFailures += 1;
    s.lastErrorCode = errorCode;
    s.lastErrorMessage = message;

    if (errorCode === "INVALID_API_KEY" || errorCode === "MISSING_API_KEY") {
      s.probedConnected = false;
      s.verifiedWorking = false;
    }

    if (errorCode === "RATE_LIMITED" || errorCode === "QUOTA_EXPIRED") {
      const waitMs = retryAfterMs > 0 ? retryAfterMs : this.defaultRateLimitCooldownMs;
      s.rateLimitUntilMs = Math.max(s.rateLimitUntilMs, now + waitMs);
    }

    if (s.consecutiveFailures >= this.circuitFailureThreshold) {
      s.circuitOpenedAtMs = now;
    }
  }

  getProviderSnapshot(providerId, { keyConfigured = false, vaultError = null } = {}) {
    const s = this._ensure(providerId);
    const now = this.nowFn();
    const rateLimited = s.rateLimitUntilMs > now;

    let circuitState = "CLOSED";
    if (s.circuitOpenedAtMs > 0) {
      if (now - s.circuitOpenedAtMs < this.circuitCooldownMs) {
        circuitState = "OPEN";
      } else {
        circuitState = "HALF_OPEN";
      }
    }

    let diagnosticState = DIAGNOSTIC_STATES.NOT_CONFIGURED;
    if (vaultError) {
      diagnosticState = DIAGNOSTIC_STATES.FAILED;
    } else if (!keyConfigured) {
      diagnosticState = DIAGNOSTIC_STATES.NOT_CONFIGURED;
    } else if (s.lastErrorCode === "INVALID_API_KEY") {
      diagnosticState = DIAGNOSTIC_STATES.FAILED;
    } else if (circuitState === "OPEN" || rateLimited || s.consecutiveFailures > 0) {
      diagnosticState = DIAGNOSTIC_STATES.DEGRADED;
    } else if (s.verifiedWorking) {
      diagnosticState = DIAGNOSTIC_STATES.WORKING;
    } else if (s.probedConnected) {
      diagnosticState = DIAGNOSTIC_STATES.CONNECTED;
    } else {
      // Strictly never mark a merely configured provider as WORKING before a live test/call succeeds
      diagnosticState = DIAGNOSTIC_STATES.CONFIGURED;
    }

    return {
      providerId,
      diagnosticState,
      probedConnected: s.probedConnected,
      verifiedWorking: s.verifiedWorking,
      circuitState,
      rateLimited,
      rateLimitResetEpochMs: rateLimited ? s.rateLimitUntilMs : null,
      consecutiveFailures: s.consecutiveFailures,
      lastErrorCode: s.lastErrorCode,
      lastErrorMessage: s.lastErrorMessage,
      lastSuccessfulTestEpochMs: s.lastSuccessfulTestEpochMs,
      lastProbeEpochMs: s.lastProbeEpochMs,
      latencyEmaMs: s.latencyEmaMs,
      requestsCount: s.requestsCount,
      successCount: s.successCount,
      failureCount: s.failureCount,
      totalTokensUsed: s.totalPromptTokens + s.totalCompletionTokens,
      discoveredModels: s.discoveredModels
    };
  }
}
