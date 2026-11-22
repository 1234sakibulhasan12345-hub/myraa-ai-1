import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "../pages/ChatPage";
import { DiagnosticsPage } from "../pages/DiagnosticsPage";
import { ModelsPage } from "../pages/ModelsPage";
import { MyraaBackendClient } from "../services/backendClient";
import type {
  ChatMessage,
  ModelRegistryEntry,
  ProviderStatusItem,
  SuperBrainActivity,
  SuperBrainDiagnosticsReport
} from "../types/myraa";

afterEach(() => {
  cleanup();
});

const PROVIDERS: ProviderStatusItem[] = [
  {
    providerId: "groq",
    displayName: "Groq (Free Tier)",
    freeTier: true,
    connected: true,
    statusCode: "CONNECTED_LIVE",
    errorCategory: "NONE",
    keyConfigured: true,
    keySource: "USER_VAULT",
    maskedKeyHint: "gsk_...1234",
    requiresAccountId: false,
    hasAccountId: false,
    latencyMs: 95,
    message: "Live upstream inference verified",
    models: ["openai/gpt-oss-120b"]
  }
];

const SAMPLE_ACTIVITY: SuperBrainActivity = {
  requestId: "req-123",
  status: "Completed",
  modeUsed: "MULTI",
  taskClassification: {
    taskType: "CODING_PROGRAMMING",
    taskLabel: "Coding and programming",
    complexity: "HIGH",
    summary: "Coding and programming (HIGH complexity)"
  },
  routingDecision: {
    policy: "AUTO_BALANCED",
    reason: "Multi-AI mode active across 2 distinct free providers.",
    candidateCount: 2,
    multiAiEligible: true
  },
  selectedModel: {
    providerId: "groq",
    providerName: "Groq (Free Tier)",
    modelId: "openai/gpt-oss-120b",
    role: "Synthesizer"
  },
  specialists: [
    {
      providerId: "groq",
      providerName: "Groq (Free Tier)",
      modelId: "openai/gpt-oss-120b",
      role: "Primary Architect",
      task: "Lead coding and programming response",
      status: "SUCCESS",
      latencyMs: 112,
      fallbackUsed: false
    },
    {
      providerId: "mistral",
      providerName: "Mistral AI",
      modelId: "codestral-latest",
      role: "Independent Analyst",
      task: "Provide independent technical perspective and edge cases",
      status: "SUCCESS",
      latencyMs: 165,
      fallbackUsed: true
    }
  ],
  crossReview: {
    completed: true,
    reviewerProviderId: "mistral",
    reviewerModelId: "codestral-latest",
    disagreementDetected: true,
    reviewSummary: "Reconciled null-safety edge case before final answer."
  },
  fallbackStatus: {
    triggered: true,
    reason: "RATE_LIMITED",
    attempts: [{ fromProviderId: "cohere", toProviderId: "mistral", reason: "RATE_LIMITED" }]
  },
  collaborationSummary: {
    modelsConsulted: ["groq:openai/gpt-oss-120b", "mistral:codestral-latest"],
    specialistTasksPerformed: ["Primary Architect", "Independent Analyst"],
    reviewCompleted: true,
    disagreementDetected: true,
    totalLatencyMs: 390,
    deduplicated: false
  }
};

describe("MYRAA Super Brain Web UI & Client", () => {
  it("streams real orchestration phases and final activity from /v1/brain/stream", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              phase: { status: "Analyzing", activity: { ...SAMPLE_ACTIVITY, status: "Analyzing" } }
            })}\n\n`
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              phase: { status: "Consulting AI", activity: { ...SAMPLE_ACTIVITY, status: "Consulting AI" } }
            })}\n\n`
          )
        );
        controller.enqueue(encoder.encode('data: {"delta":"Unified answer."}\n\n'));
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              done: true,
              providerId: "groq",
              modelId: "openai/gpt-oss-120b",
              latencyMs: 390,
              fallbackUsed: true,
              fallbackFromProviderId: "cohere",
              activity: SAMPLE_ACTIVITY
            })}\n\n`
          )
        );
        controller.close();
      }
    });

    const client = new MyraaBackendClient({
      fetchImpl: vi.fn(async () => new Response(stream, { status: 200 })) as unknown as typeof fetch,
      getIdToken: async () => "valid-token",
      getAppCheckToken: async () => "app-check-tok"
    });

    const seenStatuses: string[] = [];
    const res = await client.streamOrchestratedBrain("https://myraa-super-brain-backend.onrender.com", {
      prompt: "Design auth",
      mode: "MULTI",
      onPhase: (ev) => seenStatuses.push(ev.status),
      onDelta: vi.fn()
    });

    expect(seenStatuses).toEqual(["Analyzing", "Consulting AI"]);
    expect(res.text).toBe("Unified answer.");
    expect(res.activity?.crossReview.disagreementDetected).toBe(true);
    expect(res.fallbackUsed).toBe(true);
  });

  it("renders ChatPage mode selector (Auto / Single / Multi-AI) and expandable MYRAA SUPER BRAIN panel", () => {
    const onSelectBrainMode = vi.fn();
    const messages: ChatMessage[] = [
      {
        id: "msg-ai-1",
        role: "assistant",
        content: "Here is the reconciled response.",
        providerId: "groq",
        modelId: "openai/gpt-oss-120b",
        language: "AUTO",
        superBrainActivity: SAMPLE_ACTIVITY,
        createdAtMs: Date.now()
      }
    ];

    render(
      <ChatPage
        messages={messages}
        providers={PROVIDERS}
        selectedProviderId="groq"
        selectedModelId="openai/gpt-oss-120b"
        language="AUTO"
        brainMode="AUTO"
        geminiWebAvailable={true}
        isGenerating={false}
        onSelectProvider={vi.fn()}
        onSelectLanguage={vi.fn()}
        onSelectBrainMode={onSelectBrainMode}
        onSendPrompt={vi.fn()}
        onRegenerateLast={vi.fn()}
        onStopGeneration={vi.fn()}
        onNewChat={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "Auto Mode" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Multi-AI" }));
    expect(onSelectBrainMode).toHaveBeenCalledWith("MULTI");

    // Expand MYRAA SUPER BRAIN trace details
    const traceToggle = screen.getByRole("button", { name: /MYRAA SUPER BRAIN/i });
    fireEvent.click(traceToggle);
    expect(screen.getByText(/Primary Architect/i)).toBeInTheDocument();
    expect(screen.getByText(/Independent Analyst/i)).toBeInTheDocument();
    expect(screen.getByText(/Yes \(Reconciled\)/i)).toBeInTheDocument();
  });

  it("renders Unified Free-First Model Registry on ModelsPage and 11-subsystem diagnostics on DiagnosticsPage", () => {
    const sampleRegistry: ModelRegistryEntry[] = [
      {
        key: "groq:openai/gpt-oss-120b",
        providerId: "groq",
        providerName: "Groq (Free Tier)",
        modelId: "openai/gpt-oss-120b",
        displayName: "GPT-OSS 120B (Groq)",
        freeEligible: true,
        freeQuotaNotes: "Free Tier",
        capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
        contextLimit: 131072,
        speedTier: "ULTRA_FAST",
        qualityTier: "FLAGSHIP",
        connectionStatus: "WORKING",
        diagnosticState: "WORKING",
        rateLimitStatus: "OK",
        lastSuccessfulTestEpochMs: Date.now(),
        availability: "AVAILABLE",
        latencyEmaMs: 90,
        keySource: "USER_VAULT"
      },
      {
        key: "openai_gpt:gpt-4.1-mini",
        providerId: "openai_gpt",
        providerName: "OpenAI GPT",
        modelId: "gpt-4.1-mini",
        displayName: "gpt-4.1-mini",
        freeEligible: false,
        freeQuotaNotes: "Paid tier",
        capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
        contextLimit: 32768,
        speedTier: "BALANCED",
        qualityTier: "STANDARD",
        connectionStatus: "NOT CONFIGURED",
        diagnosticState: "NOT CONFIGURED",
        rateLimitStatus: "OK",
        lastSuccessfulTestEpochMs: null,
        availability: "PAID_RESTRICTED",
        latencyEmaMs: null,
        keySource: "NONE"
      }
    ];

    render(
      <ModelsPage
        backendUrl="https://myraa-super-brain-backend.onrender.com"
        providers={PROVIDERS}
        modelRegistry={sampleRegistry}
        selectedProviderId="groq"
        selectedModelId="openai/gpt-oss-120b"
        routingPolicy="AUTO_BALANCED"
        onSelectDefaultModel={vi.fn()}
        onChangeRoutingPolicy={vi.fn()}
        onGoToChat={vi.fn()}
      />
    );

    expect(screen.getByText(/Unified Free-First AI Model Registry/i)).toBeInTheDocument();
    expect(screen.getByText("FREE ELIGIBLE")).toBeInTheDocument();
    expect(screen.getByText("PAID RESTRICTED")).toBeInTheDocument();
    cleanup();

    const report: SuperBrainDiagnosticsReport = {
      generatedAtEpochMs: Date.now(),
      liveProbed: true,
      subsystems: [
        { id: "master_orchestrator", label: "Master Orchestrator", status: "WORKING", detail: "Ready" },
        { id: "model_registry", label: "Model Registry", status: "WORKING", detail: "Ready" },
        { id: "multi_ai_coordinator", label: "Multi-AI Coordinator", status: "DEGRADED", detail: "1 provider" }
      ],
      providers: [
        {
          providerId: "groq",
          displayName: "Groq (Free Tier)",
          freeEligible: true,
          diagnosticState: "WORKING",
          keySource: "USER_VAULT",
          maskedKeyHint: "gsk_...1234",
          circuitState: "CLOSED",
          rateLimited: false,
          latencyEmaMs: 92,
          lastSuccessfulTestEpochMs: Date.now(),
          lastErrorCode: "",
          lastErrorMessage: ""
        }
      ],
      summary: {
        configuredProvidersCount: 1,
        workingProvidersCount: 1,
        availableFreeProvidersCount: 1,
        multiAiReady: false,
        fallbackReady: false
      }
    };

    render(
      <DiagnosticsPage
        backendUrl="https://myraa-super-brain-backend.onrender.com"
        health={null}
        vaultDiagnostics={null}
        brainDiagnostics={report}
        onHealthUpdated={vi.fn()}
      />
    );

    expect(screen.getByText("Master Orchestrator")).toBeInTheDocument();
    expect(screen.getByText("Multi-AI Coordinator")).toBeInTheDocument();
    expect(screen.getAllByText("WORKING").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("DEGRADED")).toBeInTheDocument();
  });
});
