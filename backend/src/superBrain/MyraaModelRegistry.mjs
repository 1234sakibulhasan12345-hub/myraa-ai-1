import { PROVIDER_CONFIGS } from "../aiProviders.mjs";

const MODEL_CAPABILITY_OVERRIDES = {
  // Google Gemini (Free Tier)
  "google_gemini:gemini-2.5-flash": {
    displayName: "Gemini 2.5 Flash",
    freeQuotaNotes: "Google AI Studio / Gemini API Free Tier (RPM & daily quota capped)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: true, longContext: true },
    contextLimit: 1048576,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "google_gemini:gemini-2.5-pro": {
    displayName: "Gemini 2.5 Pro",
    freeQuotaNotes: "Google AI Studio Free Tier (lower RPM/RPD than Flash)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: true, longContext: true },
    contextLimit: 1048576,
    speedTier: "BALANCED",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "google_gemini:gemini-2.0-flash": {
    displayName: "Gemini 2.0 Flash",
    freeQuotaNotes: "Google AI Studio Free Tier",
    capabilities: { chat: true, coding: true, reasoning: false, vision: true, longContext: true },
    contextLimit: 1048576,
    speedTier: "ULTRA_FAST",
    qualityTier: "STANDARD",
    verifiedFree: true
  },

  // Groq (Free Tier)
  "groq:openai/gpt-oss-120b": {
    displayName: "GPT-OSS 120B (Groq)",
    freeQuotaNotes: "Groq Developer Free Tier (rate-limited RPM/TPM)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "groq:openai/gpt-oss-20b": {
    displayName: "GPT-OSS 20B (Groq)",
    freeQuotaNotes: "Groq Developer Free Tier",
    capabilities: { chat: true, coding: true, reasoning: false, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "STANDARD",
    verifiedFree: true
  },
  "groq:llama-3.1-8b-instant": {
    displayName: "Llama 3.1 8B Instant (Groq)",
    freeQuotaNotes: "Groq Free Tier high-throughput instant model",
    capabilities: { chat: true, coding: false, reasoning: false, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "FAST",
    verifiedFree: true
  },

  // Mistral
  "mistral:mistral-small-latest": {
    displayName: "Mistral Small Latest",
    freeQuotaNotes: "Mistral Experiment Free Tier (La Plateforme rate limits)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: false },
    contextLimit: 32768,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "mistral:codestral-latest": {
    displayName: "Codestral Latest",
    freeQuotaNotes: "Mistral Free Coding Specialist Tier",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 256000,
    speedTier: "FAST",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "mistral:ministral-8b-latest": {
    displayName: "Ministral 8B",
    freeQuotaNotes: "Mistral Free Experiment Tier",
    capabilities: { chat: true, coding: false, reasoning: false, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "FAST",
    verifiedFree: true
  },
  "mistral:open-mistral-nemo": {
    displayName: "Open Mistral Nemo",
    freeQuotaNotes: "Mistral Free Experiment Tier",
    capabilities: { chat: true, coding: true, reasoning: false, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "FAST",
    qualityTier: "STANDARD",
    verifiedFree: true
  },

  // Cohere
  "cohere:command-a-03-2025": {
    displayName: "Cohere Command A (03-2025)",
    freeQuotaNotes: "Cohere Trial Key (non-commercial RPM capped)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 256000,
    speedTier: "BALANCED",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "cohere:command-r-plus-08-2024": {
    displayName: "Cohere Command R+",
    freeQuotaNotes: "Cohere Trial Key (rate-limited)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "BALANCED",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "cohere:command-r7b-12-2024": {
    displayName: "Cohere Command R7B",
    freeQuotaNotes: "Cohere Trial Key",
    capabilities: { chat: true, coding: false, reasoning: false, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "FAST",
    qualityTier: "STANDARD",
    verifiedFree: true
  },

  // Cloudflare Workers AI
  "cloudflare_ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast": {
    displayName: "Llama 3.3 70B FP8 Fast (Cloudflare)",
    freeQuotaNotes: "10,000 free Neurons/day on Cloudflare Workers AI",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: false },
    contextLimit: 24576,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "cloudflare_ai:@cf/meta/llama-3.1-8b-instruct": {
    displayName: "Llama 3.1 8B (Cloudflare)",
    freeQuotaNotes: "10,000 free Neurons/day",
    capabilities: { chat: true, coding: false, reasoning: false, vision: false, longContext: false },
    contextLimit: 32768,
    speedTier: "ULTRA_FAST",
    qualityTier: "FAST",
    verifiedFree: true
  },
  "cloudflare_ai:@cf/meta/llama-4-scout-17b-16e-instruct": {
    displayName: "Llama 4 Scout 17B (Cloudflare)",
    freeQuotaNotes: "10,000 free Neurons/day (multimodal-capable model)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: true, longContext: true },
    contextLimit: 131072,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },

  // OpenRouter Free
  "openrouter_free:openrouter/free": {
    displayName: "OpenRouter Free Auto-Router",
    freeQuotaNotes: "Strictly routes across verified $0 prompt/completion models",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "BALANCED",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "openrouter_free:meta-llama/llama-3.3-70b-instruct:free": {
    displayName: "Llama 3.3 70B (:free)",
    freeQuotaNotes: "OpenRouter :free tier (shared community rate limit)",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "BALANCED",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "openrouter_free:qwen/qwen3-coder:free": {
    displayName: "Qwen3 Coder (:free)",
    freeQuotaNotes: "OpenRouter :free coding specialist",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 262144,
    speedTier: "BALANCED",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "openrouter_free:deepseek/deepseek-r1-0528:free": {
    displayName: "DeepSeek R1 (:free)",
    freeQuotaNotes: "OpenRouter :free reasoning specialist",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 163840,
    speedTier: "BALANCED",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },

  // NVIDIA NIM
  "nvidia_nim:deepseek-ai/deepseek-v4.1-flash": {
    displayName: "DeepSeek V4.1 Flash (NIM)",
    freeQuotaNotes: "NVIDIA NIM Free Developer Credits",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "FAST",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "nvidia_nim:google/gemma-3-12b-it": {
    displayName: "Gemma 3 12B IT (NIM)",
    freeQuotaNotes: "NVIDIA NIM Free Developer Credits",
    capabilities: { chat: true, coding: true, reasoning: false, vision: true, longContext: true },
    contextLimit: 131072,
    speedTier: "FAST",
    qualityTier: "STANDARD",
    verifiedFree: true
  },
  "nvidia_nim:google/gemma-4-31b-it": {
    displayName: "Gemma 4 31B IT (NIM)",
    freeQuotaNotes: "NVIDIA NIM Free Developer Credits",
    capabilities: { chat: true, coding: true, reasoning: true, vision: true, longContext: true },
    contextLimit: 131072,
    speedTier: "BALANCED",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "nvidia_nim:mistralai/mistral-large-4-1t-a52b": {
    displayName: "Mistral Large 4 (NIM)",
    freeQuotaNotes: "NVIDIA NIM Free Developer Credits",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "BALANCED",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },

  // SambaNova
  "sambanova:Meta-Llama-3.3-70B-Instruct": {
    displayName: "Llama 3.3 70B (SambaNova)",
    freeQuotaNotes: "SambaNova Cloud Free Developer Tier",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "sambanova:GLM-5.3": {
    displayName: "GLM 5.3 (SambaNova)",
    freeQuotaNotes: "SambaNova Cloud Free Developer Tier",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  },
  "sambanova:gpt-oss-120b": {
    displayName: "GPT-OSS 120B (SambaNova)",
    freeQuotaNotes: "SambaNova Cloud Free Developer Tier",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 131072,
    speedTier: "ULTRA_FAST",
    qualityTier: "FLAGSHIP",
    verifiedFree: true
  },
  "sambanova:gemma-4-31B-it": {
    displayName: "Gemma 4 31B (SambaNova)",
    freeQuotaNotes: "SambaNova Cloud Free Developer Tier",
    capabilities: { chat: true, coding: true, reasoning: true, vision: false, longContext: true },
    contextLimit: 128000,
    speedTier: "FAST",
    qualityTier: "HIGH",
    verifiedFree: true
  }
};

export function isVerifiedFreeModel(providerId, modelId, cfg) {
  if (!cfg || !cfg.freeTier) return false;
  const override = MODEL_CAPABILITY_OVERRIDES[`${providerId}:${modelId}`];
  if (override) {
    return override.verifiedFree === true;
  }
  // Strict policy: on OpenRouter, never treat an unknown/unverified model as free unless explicitly :free or openrouter/free
  if (providerId === "openrouter_free") {
    return modelId === "openrouter/free" || modelId.endsWith(":free");
  }
  return Boolean(cfg.freeTier && cfg.availableModels.includes(modelId));
}

export class MyraaModelRegistry {
  constructor({ aiRouter, healthMonitor }) {
    this.aiRouter = aiRouter;
    this.healthMonitor = healthMonitor;
  }

  getModels({ userId = "", includePaid = true } = {}) {
    const entries = [];
    for (const cfg of Object.values(PROVIDER_CONFIGS)) {
      if (!includePaid && !cfg.freeTier) continue;
      const creds = this.aiRouter.resolveCredentials(cfg.providerId, userId);
      const hasAccount = !cfg.requiresAccountId || Boolean(creds.accountId);
      const keyReady = Boolean(!creds.vaultError && creds.apiKey && hasAccount);
      const providerHealth = this.healthMonitor.getProviderSnapshot(cfg.providerId, {
        keyConfigured: keyReady,
        vaultError: creds.vaultError
      });

      const modelIds = providerHealth.discoveredModels?.length
        ? providerHealth.discoveredModels
        : cfg.availableModels;

      for (const modelId of modelIds) {
        const override = MODEL_CAPABILITY_OVERRIDES[`${cfg.providerId}:${modelId}`];
        const freeEligible = isVerifiedFreeModel(cfg.providerId, modelId, cfg);
        const speedTier = override?.speedTier || (cfg.providerId === "groq" || cfg.providerId === "sambanova" ? "ULTRA_FAST" : "BALANCED");
        const qualityTier = override?.qualityTier || (modelId.includes("120b") || modelId.includes("70b") || modelId.includes("pro") || modelId.includes("coder") || modelId.includes("r1") ? "HIGH" : "STANDARD");
        const capabilities = override?.capabilities || {
          chat: true,
          coding: /coder|120b|70b|command-a|gemini-2\.5|deepseek/i.test(modelId),
          reasoning: /r1|reason|120b|70b|2\.5-pro|command-a|glm/i.test(modelId),
          vision: /vision|gemini-2|scout|gemma-3|gemma-4/i.test(modelId),
          longContext: true
        };

        const rateLimited = providerHealth.rateLimited;
        const circuitOpen = providerHealth.circuitState === "OPEN";
        const availableForAuto = Boolean(freeEligible && keyReady && !circuitOpen && !rateLimited);

        entries.push({
          key: `${cfg.providerId}:${modelId}`,
          providerId: cfg.providerId,
          providerName: cfg.displayName,
          modelId,
          displayName: override?.displayName || modelId,
          freeEligible,
          freeQuotaNotes: cfg.freeTier
            ? override?.freeQuotaNotes || "Verified provider free tier"
            : "Paid tier (disabled for automatic routing & fallback)",
          capabilities,
          contextLimit: override?.contextLimit || 32768,
          speedTier,
          qualityTier,
          connectionStatus: keyReady ? providerHealth.diagnosticState : "NOT CONFIGURED",
          diagnosticState: providerHealth.diagnosticState,
          rateLimitStatus: rateLimited ? "RATE_LIMITED" : "OK",
          lastSuccessfulTestEpochMs: providerHealth.lastSuccessfulTestEpochMs,
          availability: availableForAuto
            ? "AVAILABLE"
            : !keyReady
            ? "NOT_CONFIGURED"
            : circuitOpen
            ? "CIRCUIT_OPEN"
            : rateLimited
            ? "RATE_LIMITED"
            : !freeEligible
            ? "PAID_RESTRICTED"
            : "UNAVAILABLE",
          latencyEmaMs: providerHealth.latencyEmaMs,
          keySource: creds.source
        });
      }
    }
    return entries;
  }
}
