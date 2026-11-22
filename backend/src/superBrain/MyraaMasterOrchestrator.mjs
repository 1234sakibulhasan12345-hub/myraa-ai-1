import crypto from "node:crypto";
import { PROVIDER_CONFIGS, ProviderCallError } from "../aiProviders.mjs";
import { MyraaAnswerSynthesizer } from "./MyraaAnswerSynthesizer.mjs";
import { MyraaCollaborationLogger, redactSecrets } from "./MyraaCollaborationLogger.mjs";
import { MyraaFallbackManager } from "./MyraaFallbackManager.mjs";
import { MyraaIntelligentRouter } from "./MyraaIntelligentRouter.mjs";
import { MyraaModelRegistry } from "./MyraaModelRegistry.mjs";
import { MyraaMultiAiCoordinator } from "./MyraaMultiAiCoordinator.mjs";
import { DIAGNOSTIC_STATES, MyraaProviderHealthMonitor } from "./MyraaProviderHealthMonitor.mjs";
import { MyraaResponseEvaluator } from "./MyraaResponseEvaluator.mjs";
import { MyraaTaskClassifier } from "./MyraaTaskClassifier.mjs";

export class MyraaMasterOrchestrator {
  constructor(options = {}) {
    this.aiRouter = options.aiRouter;
    this.classifier = options.classifier || new MyraaTaskClassifier();
    this.healthMonitor = options.healthMonitor || new MyraaProviderHealthMonitor(options.healthMonitorOptions);
    this.modelRegistry = options.modelRegistry || new MyraaModelRegistry({
      aiRouter: this.aiRouter,
      healthMonitor: this.healthMonitor
    });
    this.router = options.router || new MyraaIntelligentRouter({
      modelRegistry: this.modelRegistry,
      healthMonitor: this.healthMonitor
    });
    this.fallbackManager = options.fallbackManager || new MyraaFallbackManager({
      aiRouter: this.aiRouter,
      healthMonitor: this.healthMonitor,
      defaultTimeoutMs: options.timeoutMs || 25_000,
      maxFallbackHops: options.maxFallbackHops || 4
    });
    this.evaluator = options.evaluator || new MyraaResponseEvaluator();
    this.synthesizer = options.synthesizer || new MyraaAnswerSynthesizer({
      fallbackManager: this.fallbackManager
    });
    this.coordinator = options.coordinator || new MyraaMultiAiCoordinator({
      fallbackManager: this.fallbackManager,
      evaluator: this.evaluator,
      synthesizer: this.synthesizer,
      maxParallelRequests: options.maxParallelRequests || 3,
      dedupTtlMs: options.dedupTtlMs ?? 4000
    });
    this.logger = options.logger || new MyraaCollaborationLogger();
  }

  getRegistrySnapshot({ userId = "", includePaid = true } = {}) {
    return {
      policy: "FREE_FIRST_STRICT",
      models: this.modelRegistry.getModels({ userId, includePaid })
    };
  }

  async getDiagnosticsSnapshot({
    userId = "",
    runLiveProbes = false,
    authVerifierStatus = null,
    appCheckStatus = null,
    vaultStats = null
  } = {}) {
    if (runLiveProbes) {
      const liveStatuses = await this.aiRouter.getProviderStatuses({ liveProbe: true, userId });
      for (const st of liveStatuses) {
        if (st.keyConfigured || st.lastErrorCode === "INVALID_API_KEY" || st.statusCode === "INVALID_API_KEY") {
          this.healthMonitor.recordProbeResult(st.providerId, st);
        }
      }
    }

    const models = this.modelRegistry.getModels({ userId, includePaid: true });
    const freeModels = models.filter((m) => m.freeEligible);
    const availableFreeProviders = new Set(
      freeModels.filter((m) => m.availability === "AVAILABLE").map((m) => m.providerId)
    );

    const providerDiagnostics = Object.values(PROVIDER_CONFIGS).map((cfg) => {
      const creds = this.aiRouter.resolveCredentials(cfg.providerId, userId);
      const hasAccount = !cfg.requiresAccountId || Boolean(creds.accountId);
      const keyConfigured = Boolean(!creds.vaultError && creds.apiKey && hasAccount);
      const snap = this.healthMonitor.getProviderSnapshot(cfg.providerId, {
        keyConfigured,
        vaultError: creds.vaultError
      });
      return {
        providerId: cfg.providerId,
        displayName: cfg.displayName,
        freeEligible: Boolean(cfg.freeTier),
        diagnosticState: snap.diagnosticState,
        keySource: creds.source,
        maskedKeyHint: creds.maskedHint,
        circuitState: snap.circuitState,
        rateLimited: snap.rateLimited,
        latencyEmaMs: snap.latencyEmaMs,
        lastSuccessfulTestEpochMs: snap.lastSuccessfulTestEpochMs,
        lastErrorCode: snap.lastErrorCode,
        lastErrorMessage: redactSecrets(snap.lastErrorMessage || "")
      };
    });

    const configuredProvidersCount = providerDiagnostics.filter(
      (p) => p.diagnosticState !== DIAGNOSTIC_STATES.NOT_CONFIGURED
    ).length;
    const workingProvidersCount = providerDiagnostics.filter(
      (p) => p.diagnosticState === DIAGNOSTIC_STATES.WORKING
    ).length;
    const connectedProvidersCount = providerDiagnostics.filter(
      (p) => p.diagnosticState === DIAGNOSTIC_STATES.WORKING || p.diagnosticState === DIAGNOSTIC_STATES.CONNECTED
    ).length;

    const multiAiReady = availableFreeProviders.size >= 2;
    const fallbackReady = availableFreeProviders.size >= 2;

    const subsystems = [
      {
        id: "master_orchestrator",
        label: "Master Orchestrator",
        status: configuredProvidersCount > 0 ? DIAGNOSTIC_STATES.WORKING : DIAGNOSTIC_STATES.CONFIGURED,
        detail: configuredProvidersCount > 0
          ? `Ready to orchestrate across ${availableFreeProviders.size} eligible free provider(s).`
          : "Initialized and standing by; connect at least one AI provider key to activate inference."
      },
      {
        id: "model_registry",
        label: "Model Registry",
        status: DIAGNOSTIC_STATES.WORKING,
        detail: `${freeModels.length} free-tier models cataloged (${models.filter((m) => !m.freeEligible).length} paid-restricted excluded from auto-routing).`
      },
      {
        id: "ai_router",
        label: "AI Router",
        status: availableFreeProviders.size > 0 ? DIAGNOSTIC_STATES.WORKING : DIAGNOSTIC_STATES.DEGRADED,
        detail: availableFreeProviders.size > 0
          ? `Free-first dynamic routing active across ${availableFreeProviders.size} provider(s).`
          : "No active free provider currently available for routing."
      },
      {
        id: "multi_ai_coordinator",
        label: "Multi-AI Coordinator",
        status: multiAiReady
          ? DIAGNOSTIC_STATES.WORKING
          : availableFreeProviders.size === 1
          ? DIAGNOSTIC_STATES.DEGRADED
          : DIAGNOSTIC_STATES.NOT_CONFIGURED,
        detail: multiAiReady
          ? `Multi-AI collaboration enabled (${availableFreeProviders.size} distinct free providers available).`
          : availableFreeProviders.size === 1
          ? "Single free provider connected; connect a second free provider to unlock multi-AI cross-review."
          : "Requires at least 2 connected free providers."
      },
      {
        id: "provider_availability",
        label: "Provider Availability",
        status: workingProvidersCount > 0
          ? DIAGNOSTIC_STATES.WORKING
          : connectedProvidersCount > 0
          ? DIAGNOSTIC_STATES.CONNECTED
          : configuredProvidersCount > 0
          ? DIAGNOSTIC_STATES.CONFIGURED
          : DIAGNOSTIC_STATES.NOT_CONFIGURED,
        detail: `${workingProvidersCount} working (verified live), ${configuredProvidersCount} configured of ${providerDiagnostics.length} supported.`
      },
      {
        id: "collaboration_capability",
        label: "Collaboration Capability",
        status: multiAiReady ? DIAGNOSTIC_STATES.WORKING : DIAGNOSTIC_STATES.DEGRADED,
        detail: multiAiReady
          ? "Parallel specialists + independent peer review + answer synthesis active."
          : "Operating in single-model mode until >=2 free providers are active."
      },
      {
        id: "fallback_availability",
        label: "Fallback Availability",
        status: fallbackReady ? DIAGNOSTIC_STATES.WORKING : DIAGNOSTIC_STATES.DEGRADED,
        detail: fallbackReady
          ? `${availableFreeProviders.size - 1} automatic free-tier failover path(s) ready.`
          : "Zero backup free providers available for automatic failover."
      },
      {
        id: "secure_key_storage",
        label: "Secure Key Storage",
        status: vaultStats?.persistentMasterKey ? DIAGNOSTIC_STATES.WORKING : DIAGNOSTIC_STATES.DEGRADED,
        detail: vaultStats?.persistentMasterKey
          ? "Encrypted AES-256-GCM vault backed by MYRAA_KEY_VAULT_SECRET."
          : "Running on ephemeral runtime secret; configure persistent MYRAA_KEY_VAULT_SECRET in Render."
      },
      {
        id: "backend_connection",
        label: "Backend Connection",
        status: DIAGNOSTIC_STATES.WORKING,
        detail: "MYRAA Super Brain backend HTTP/SSE runtime healthy."
      },
      {
        id: "firebase_auth",
        label: "Firebase Authentication",
        status: authVerifierStatus?.status || DIAGNOSTIC_STATES.WORKING,
        detail: authVerifierStatus?.detail || "Protected /v1/* endpoints require valid Firebase Bearer ID token."
      },
      {
        id: "app_check",
        label: "App Check",
        status: appCheckStatus?.status || DIAGNOSTIC_STATES.CONFIGURED,
        detail: appCheckStatus?.detail || "Firebase App Check verification active."
      }
    ];

    return {
      generatedAtEpochMs: Date.now(),
      liveProbed: Boolean(runLiveProbes),
      subsystems,
      providers: providerDiagnostics,
      summary: {
        configuredProvidersCount,
        workingProvidersCount,
        availableFreeProvidersCount: availableFreeProviders.size,
        multiAiReady,
        fallbackReady
      }
    };
  }

  async orchestrate({
    userId = "",
    prompt,
    systemPrompt = "",
    history = [],
    mode = "AUTO",
    routingPolicy = "AUTO_BALANCED",
    preferredProviderId = "",
    preferredModelId = "",
    allowPaidExplicit = false,
    allowFallback = true,
    hasImage = false,
    hasDocument = false,
    language = "AUTO",
    jsonMode = false,
    onPhase,
    parentSignal
  }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      throw new ProviderCallError("Prompt is required.", 400, "INVALID_REQUEST", "CONFIGURATION_ERROR");
    }

    const requestId = crypto.randomUUID();
    const taskClassification = this.classifier.classify({
      prompt: cleanPrompt,
      history,
      hasImage,
      hasDocument,
      language
    });

    const sessionLog = this.logger.createSession({
      requestId,
      modeUsed: mode,
      taskClassification,
      routingDecision: null
    });

    sessionLog.recordStage("Analyzing", taskClassification.summary);
    onPhase?.({ status: "Analyzing", activity: sessionLog.snapshot() });

    const routingPlan = this.router.plan({
      taskClassification,
      mode,
      routingPolicy,
      preferredProviderId,
      preferredModelId,
      allowPaidExplicit,
      userId
    });
    sessionLog.setRouting(routingPlan);
    sessionLog.recordStage("Routing", routingPlan.reason);
    onPhase?.({ status: "Routing", activity: sessionLog.snapshot() });

    if (!routingPlan.primary) {
      const failedActivity = sessionLog.finalize("Failed");
      onPhase?.({ status: "Failed", activity: failedActivity });
      throw new ProviderCallError(routingPlan.reason, 503, "MISSING_API_KEY", "CONFIGURATION_ERROR");
    }

    try {
      return await this.coordinator.coordinate({
        userId,
        prompt: cleanPrompt,
        systemPrompt,
        history,
        language,
        jsonMode,
        allowFallback,
        taskClassification,
        routingPlan,
        sessionLog,
        onPhase,
        parentSignal
      });
    } catch (err) {
      const failedActivity = sessionLog.finalize("Failed");
      onPhase?.({ status: "Failed", activity: failedActivity });
      throw err;
    }
  }
}
