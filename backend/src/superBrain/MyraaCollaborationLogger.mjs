const SECRET_PATTERNS = [
  /gsk_[A-Za-z0-9_-]{8,}/g,
  /sk-or-v1-[A-Za-z0-9_-]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /nvapi-[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi
];

export function redactSecrets(text) {
  let out = String(text || "");
  for (const rx of SECRET_PATTERNS) {
    out = out.replace(rx, "[REDACTED_CREDENTIAL]");
  }
  return out;
}

export class MyraaCollaborationLogger {
  createSession({ requestId, modeUsed, taskClassification, routingDecision }) {
    const startedAtMs = Date.now();
    const state = {
      requestId,
      status: "Analyzing",
      modeUsed,
      taskClassification,
      routingDecision,
      selectedModel: routingDecision?.primary
        ? {
            providerId: routingDecision.primary.providerId,
            providerName: routingDecision.primary.providerName,
            modelId: routingDecision.primary.modelId,
            role: "Primary Model"
          }
        : null,
      specialists: [],
      crossReview: {
        completed: false,
        reviewerProviderId: "",
        reviewerModelId: "",
        disagreementDetected: false,
        reviewSummary: ""
      },
      fallbackStatus: {
        triggered: false,
        reason: "",
        attempts: []
      },
      collaborationSummary: {
        modelsConsulted: [],
        specialistTasksPerformed: [],
        reviewCompleted: false,
        disagreementDetected: false,
        totalLatencyMs: 0,
        deduplicated: false
      },
      timeline: []
    };

    return {
      recordStage: (status, detail = "") => {
        state.status = status;
        state.timeline.push({
          status,
          detail: redactSecrets(detail),
          atEpochMs: Date.now()
        });
      },
      setRouting: (decision) => {
        state.routingDecision = {
          policy: decision.policy,
          reason: redactSecrets(decision.reason),
          candidateCount: decision.candidateCount,
          multiAiEligible: decision.multiAiEligible
        };
        if (decision.primary) {
          state.selectedModel = {
            providerId: decision.primary.providerId,
            providerName: decision.primary.providerName,
            modelId: decision.primary.modelId,
            role: "Primary Model"
          };
        }
      },
      addSpecialistResult: (entry) => {
        state.specialists.push({
          providerId: entry.providerId,
          providerName: entry.providerName || entry.providerId,
          modelId: entry.modelId,
          role: entry.role,
          task: redactSecrets(entry.task),
          status: entry.status,
          latencyMs: Number(entry.latencyMs || 0),
          fallbackUsed: Boolean(entry.fallbackUsed),
          errorMessage: entry.errorMessage ? redactSecrets(entry.errorMessage) : undefined
        });
        if (entry.status === "SUCCESS") {
          const label = `${entry.providerId}:${entry.modelId}`;
          if (!state.collaborationSummary.modelsConsulted.includes(label)) {
            state.collaborationSummary.modelsConsulted.push(label);
          }
          state.collaborationSummary.specialistTasksPerformed.push(entry.role);
        }
      },
      recordFallback: ({ fromProviderId, toProviderId, reason }) => {
        state.fallbackStatus.triggered = true;
        state.fallbackStatus.reason = redactSecrets(reason);
        state.fallbackStatus.attempts.push({
          fromProviderId,
          toProviderId,
          reason: redactSecrets(reason)
        });
      },
      setCrossReview: ({ completed, reviewerProviderId, reviewerModelId, disagreementDetected, reviewSummary }) => {
        state.crossReview = {
          completed: Boolean(completed),
          reviewerProviderId: reviewerProviderId || "",
          reviewerModelId: reviewerModelId || "",
          disagreementDetected: Boolean(disagreementDetected),
          reviewSummary: redactSecrets(reviewSummary || "")
        };
        state.collaborationSummary.reviewCompleted = Boolean(completed);
        state.collaborationSummary.disagreementDetected = Boolean(disagreementDetected);
        if (completed && reviewerProviderId && reviewerModelId) {
          const label = `${reviewerProviderId}:${reviewerModelId}`;
          if (!state.collaborationSummary.modelsConsulted.includes(label)) {
            state.collaborationSummary.modelsConsulted.push(label);
          }
        }
      },
      setFinalModel: ({ providerId, providerName, modelId }) => {
        if (providerId && modelId) {
          state.selectedModel = {
            providerId,
            providerName: providerName || providerId,
            modelId,
            role: state.specialists.length > 1 ? "Synthesizer" : "Primary Model"
          };
          const label = `${providerId}:${modelId}`;
          if (!state.collaborationSummary.modelsConsulted.includes(label)) {
            state.collaborationSummary.modelsConsulted.push(label);
          }
        }
      },
      markDeduplicated: () => {
        state.collaborationSummary.deduplicated = true;
      },
      finalize: (status = "Completed") => {
        state.status = status;
        state.collaborationSummary.totalLatencyMs = Math.max(1, Date.now() - startedAtMs);
        return structuredClone(state);
      },
      snapshot: () => {
        state.collaborationSummary.totalLatencyMs = Math.max(1, Date.now() - startedAtMs);
        return structuredClone(state);
      }
    };
  }
}
