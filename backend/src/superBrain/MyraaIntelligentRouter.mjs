const SPEED_SCORE = { ULTRA_FAST: 30, FAST: 22, BALANCED: 14 };
const QUALITY_SCORE = { FLAGSHIP: 36, HIGH: 26, STANDARD: 16, FAST: 10 };

export class MyraaIntelligentRouter {
  constructor({ modelRegistry, healthMonitor }) {
    this.modelRegistry = modelRegistry;
    this.healthMonitor = healthMonitor;
  }

  scoreEntry(entry, taskClassification, routingPolicy, preferredProviderId, preferredModelId) {
    let score = 0;
    const caps = entry.capabilities || {};

    if (taskClassification.requiresVision && caps.vision) score += 45;
    if (taskClassification.requiresVision && !caps.vision) score -= 80;
    if (taskClassification.requiresLongContext && entry.contextLimit >= 100000) score += 20;

    switch (taskClassification.taskType) {
      case "CODING_PROGRAMMING":
      case "TECHNICAL_TROUBLESHOOTING":
        if (caps.coding) score += 28;
        if (caps.reasoning) score += 16;
        if (entry.modelId.includes("coder")) score += 12;
        break;
      case "COMPLEX_REASONING":
      case "MATHEMATICS":
        if (caps.reasoning) score += 32;
        if (entry.modelId.includes("r1") || entry.modelId.includes("pro") || entry.modelId.includes("120b")) score += 10;
        break;
      case "IMAGE_UNDERSTANDING":
        if (caps.vision) score += 50;
        break;
      case "DOCUMENT_ANALYSIS":
      case "SUMMARIZATION":
      case "RESEARCH_INFO":
        if (entry.contextLimit >= 128000) score += 20;
        if (caps.reasoning) score += 14;
        break;
      default:
        if (caps.chat) score += 12;
        break;
    }

    if (routingPolicy === "ULTRA_FAST") {
      score += (SPEED_SCORE[entry.speedTier] || 10) * 1.4;
      score += (QUALITY_SCORE[entry.qualityTier] || 12) * 0.5;
    } else if (routingPolicy === "QUALITY_DEFAULT") {
      score += (QUALITY_SCORE[entry.qualityTier] || 12) * 1.3;
      score += (SPEED_SCORE[entry.speedTier] || 10) * 0.5;
    } else {
      score += QUALITY_SCORE[entry.qualityTier] || 14;
      score += SPEED_SCORE[entry.speedTier] || 14;
    }

    if (typeof entry.latencyEmaMs === "number" && entry.latencyEmaMs > 0) {
      if (entry.latencyEmaMs < 900) score += 8;
      else if (entry.latencyEmaMs > 4500) score -= 8;
    }

    if (entry.diagnosticState === "WORKING") score += 10;
    else if (entry.diagnosticState === "CONNECTED") score += 6;
    else if (entry.diagnosticState === "DEGRADED") score -= 25;

    if (preferredProviderId && entry.providerId === preferredProviderId) {
      score += 18;
      if (preferredModelId && entry.modelId === preferredModelId) {
        score += 24;
      }
    }

    return score;
  }

  plan({
    taskClassification,
    mode = "AUTO",
    routingPolicy = "AUTO_BALANCED",
    preferredProviderId = "",
    preferredModelId = "",
    allowPaidExplicit = false,
    userId = ""
  } = {}) {
    const normalizedMode = ["AUTO", "SINGLE", "MULTI"].includes(mode) ? mode : "AUTO";
    const allModels = this.modelRegistry.getModels({ userId, includePaid: true });

    // Eligible free pool (configured, not circuit-open, not rate-limited, verified free)
    const freePool = allModels.filter((m) => m.freeEligible && m.availability === "AVAILABLE");

    // Fallback includes degraded/half-open configured free providers if primary pool is thin,
    // still excluding NOT_CONFIGURED, RATE_LIMITED, CIRCUIT_OPEN, and NEVER paid models.
    const freeFallbackPool = allModels.filter(
      (m) =>
        m.freeEligible &&
        !["NOT_CONFIGURED", "PAID_RESTRICTED", "RATE_LIMITED", "CIRCUIT_OPEN"].includes(m.availability)
    );

    let explicitPaidTarget = null;
    if (allowPaidExplicit && preferredProviderId) {
      explicitPaidTarget = allModels.find(
        (m) =>
          !m.freeEligible &&
          m.providerId === preferredProviderId &&
          (!preferredModelId || m.modelId === preferredModelId) &&
          m.connectionStatus !== "NOT CONFIGURED" &&
          m.availability !== "CIRCUIT_OPEN" &&
          m.availability !== "RATE_LIMITED"
      ) || null;
    }

    const scoredFree = freePool
      .map((entry) => ({
        ...entry,
        score: this.scoreEntry(entry, taskClassification, routingPolicy, preferredProviderId, preferredModelId)
      }))
      .sort((a, b) => b.score - a.score);

    // Distinct providers sorted by their best model score
    const bestByProvider = [];
    const seenProviders = new Set();
    for (const candidate of scoredFree) {
      if (!seenProviders.has(candidate.providerId)) {
        seenProviders.add(candidate.providerId);
        bestByProvider.push(candidate);
      }
    }

    // Also handle case where user explicitly chose a provider/model that isn't in catalog overrides (custom discovered model)
    let primary = explicitPaidTarget || scoredFree[0] || null;
    if (!primary && preferredProviderId && freeFallbackPool.length > 0) {
      primary = freeFallbackPool[0];
    }

    // Deduplicated fallback queue strictly from free-eligible models
    const fallbackQueue = [];
    const queuedKeys = new Set();
    if (primary) queuedKeys.add(primary.key);

    for (const candidate of [...scoredFree, ...freeFallbackPool]) {
      if (!candidate.freeEligible) continue;
      if (!queuedKeys.has(candidate.key)) {
        queuedKeys.add(candidate.key);
        fallbackQueue.push(candidate);
      }
    }

    const connectedDistinctProviders = bestByProvider.length;
    const multiAiEligible = connectedDistinctProviders >= 2;

    let collaborationStrategy = "SINGLE";
    let specialists = [];
    let reviewer = null;
    let synthesizer = null;
    let reason = "";

    if (!primary) {
      reason = "No free-tier AI provider is currently available (configure at least one provider key or wait for rate limits to clear).";
      return {
        mode: normalizedMode,
        policy: routingPolicy,
        collaborationStrategy: "UNAVAILABLE",
        multiAiEligible: false,
        candidateCount: 0,
        reason,
        primary: null,
        specialists: [],
        reviewer: null,
        synthesizer: null,
        fallbackQueue: []
      };
    }

    if (normalizedMode === "SINGLE") {
      collaborationStrategy = "SINGLE";
      specialists = [{ ...primary, role: "Primary Specialist", task: "Direct response generation" }];
      reason = `Single AI mode selected (${primary.providerName} • ${primary.modelId}).`;
    } else if (normalizedMode === "MULTI") {
      if (multiAiEligible) {
        collaborationStrategy = connectedDistinctProviders >= 3 ? "MULTI_DEEP" : "MULTI_DUAL";
        const selected = bestByProvider.slice(0, 3);
        specialists = selected.map((entry, idx) => ({
          ...entry,
          role: idx === 0 ? "Primary Architect" : idx === 1 ? "Independent Analyst" : "Verification Specialist",
          task:
            idx === 0
              ? `Lead ${taskClassification.taskLabel.toLowerCase()} response`
              : idx === 1
              ? "Provide independent technical perspective and edge cases"
              : "Audit accuracy, constraints, and completeness"
        }));
        reviewer = selected[1];
        synthesizer = selected[0];
        reason = `Multi-AI mode active across ${selected.length} distinct free providers.`;
      } else {
        collaborationStrategy = "SINGLE";
        specialists = [{ ...primary, role: "Primary Specialist", task: "Single-provider fallback" }];
        reason = "Multi-AI requested, but only 1 free provider is connected; using single connected model truthfully.";
      }
    } else {
      // AUTO mode: adaptive based on task complexity & multi-provider availability
      const complexity = taskClassification.complexity;
      if (complexity === "HIGH" && multiAiEligible) {
        collaborationStrategy = connectedDistinctProviders >= 3 ? "MULTI_DEEP" : "MULTI_DUAL";
        const selected = bestByProvider.slice(0, 3);
        specialists = selected.map((entry, idx) => ({
          ...entry,
          role: idx === 0 ? "Primary Solver" : idx === 1 ? "Domain Reviewer" : "Edge-Case Auditor",
          task:
            idx === 0
              ? `Solve ${taskClassification.taskLabel.toLowerCase()} core prompt`
              : idx === 1
              ? "Evaluate alternative approach & potential flaws"
              : "Check security, math, and edge-case accuracy"
        }));
        reviewer = selected[1];
        synthesizer = selected[0];
        reason = `Auto mode escalated to ${selected.length}-model collaboration for HIGH complexity ${taskClassification.taskLabel.toLowerCase()}.`;
      } else if (
        complexity === "MEDIUM" &&
        (taskClassification.requiresSecurityReview || taskClassification.isHighStakesAccuracy) &&
        multiAiEligible
      ) {
        collaborationStrategy = "SINGLE_WITH_REVIEW";
        specialists = [{ ...primary, role: "Primary Solver", task: `Solve ${taskClassification.taskLabel.toLowerCase()}` }];
        reviewer = bestByProvider.find((b) => b.providerId !== primary.providerId) || null;
        synthesizer = primary;
        reason = `Auto mode assigned primary model + independent cross-review for accuracy-sensitive ${taskClassification.taskLabel.toLowerCase()}.`;
      } else {
        collaborationStrategy = "SINGLE";
        specialists = [{ ...primary, role: "Primary Model", task: `Direct ${taskClassification.taskLabel.toLowerCase()} execution` }];
        reason = `Auto mode optimized for ${complexity} complexity (${primary.providerName} • ${primary.modelId}).`;
      }
    }

    return {
      mode: normalizedMode,
      policy: routingPolicy,
      collaborationStrategy,
      multiAiEligible,
      candidateCount: freePool.length,
      reason,
      primary,
      specialists,
      reviewer,
      synthesizer,
      fallbackQueue
    };
  }
}
