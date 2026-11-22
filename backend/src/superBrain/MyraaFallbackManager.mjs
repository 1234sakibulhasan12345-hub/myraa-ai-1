import { ProviderCallError } from "../aiProviders.mjs";
import { redactSecrets } from "./MyraaCollaborationLogger.mjs";

const FALLBACK_ELIGIBLE_ERROR_CODES = new Set([
  "RATE_LIMITED",
  "QUOTA_EXPIRED",
  "UNAVAILABLE",
  "OFFLINE",
  "PROVIDER_ERROR",
  "CONFIGURATION_ERROR",
  "PROBE_FAILED"
]);

export class MyraaFallbackManager {
  constructor({ aiRouter, healthMonitor, defaultTimeoutMs = 25_000, maxFallbackHops = 4 }) {
    this.aiRouter = aiRouter;
    this.healthMonitor = healthMonitor;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxFallbackHops = maxFallbackHops;
  }

  async executeWithTimeout({ providerId, modelId, systemPrompt, prompt, history = [], jsonMode = false, userId = "", maxTokens, temperature, timeoutMs, parentSignal }) {
    const controller = new AbortController();
    const waitMs = Number(timeoutMs || this.defaultTimeoutMs);
    let timedOut = false;

    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        throw new ProviderCallError("Request cancelled.", 499, "ABORTED", "NETWORK_ERROR");
      }
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, waitMs);

    try {
      const result = await this.aiRouter.invokeSingleProvider({
        providerId,
        modelId,
        systemPrompt,
        prompt,
        history,
        jsonMode,
        userId,
        signal: controller.signal,
        maxTokens,
        temperature
      });
      this.healthMonitor.recordInvocationSuccess(providerId, {
        latencyMs: result.latencyMs,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens
      });
      return result;
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new ProviderCallError(
          `Request to ${providerId} timed out after ${waitMs}ms.`,
          504,
          "OFFLINE",
          "NETWORK_ERROR"
        );
        this.healthMonitor.recordInvocationFailure(providerId, {
          errorCode: timeoutErr.errorCode,
          message: timeoutErr.message
        });
        throw timeoutErr;
      }

      const providerErr =
        err instanceof ProviderCallError
          ? err
          : new ProviderCallError(
              redactSecrets(err?.message || "Provider request failed"),
              502,
              "UNAVAILABLE",
              "PROVIDER_UNAVAILABLE"
            );

      this.healthMonitor.recordInvocationFailure(providerId, {
        errorCode: providerErr.errorCode,
        message: redactSecrets(providerErr.message)
      });
      throw providerErr;
    } finally {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  }

  isFallbackEligible(err) {
    if (!(err instanceof ProviderCallError)) return true;
    // Do NOT trigger generic fallback loop on invalid user key? Actually if one provider has an invalid/expired key,
    // another connected free provider can still rescue the response, UNLESS user explicitly disabled fallback or aborted.
    if (err.errorCode === "ABORTED") return false;
    return FALLBACK_ELIGIBLE_ERROR_CODES.has(err.errorCode) || err.errorCode === "INVALID_API_KEY";
  }

  async invokeWithFallback({
    primaryTarget,
    fallbackQueue = [],
    allowFallback = true,
    systemPrompt,
    prompt,
    history = [],
    jsonMode = false,
    userId = "",
    maxTokens,
    temperature,
    timeoutMs,
    parentSignal,
    onFallback
  }) {
    if (!primaryTarget) {
      throw new ProviderCallError(
        "No connected free AI provider is available right now. Check AI Providers or Diagnostics.",
        503,
        "MISSING_API_KEY",
        "CONFIGURATION_ERROR"
      );
    }

    const attempted = new Set();
    const candidates = [primaryTarget];

    if (allowFallback) {
      for (const item of fallbackQueue) {
        // Strict Free-First guarantee: NEVER auto-fallback onto paid models
        if (item && item.freeEligible === true) {
          candidates.push(item);
        }
      }
    }

    let lastError = null;
    let hopCount = 0;

    for (const candidate of candidates) {
      const key = `${candidate.providerId}:${candidate.modelId}`;
      if (attempted.has(key)) continue;
      attempted.add(key);

      if (hopCount > 0 && hopCount > this.maxFallbackHops) {
        break;
      }

      try {
        const res = await this.executeWithTimeout({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          systemPrompt,
          prompt,
          history,
          jsonMode,
          userId,
          maxTokens,
          temperature,
          timeoutMs,
          parentSignal
        });
        return {
          ...res,
          fallbackUsed: hopCount > 0,
          fallbackFromProviderId: hopCount > 0 ? primaryTarget.providerId : "",
          fallbackReason: hopCount > 0 && lastError ? lastError.errorCode : ""
        };
      } catch (err) {
        lastError = err;
        if (!allowFallback || !this.isFallbackEligible(err) || parentSignal?.aborted) {
          throw err;
        }
        hopCount += 1;
        const nextCandidate = candidates.find(
          (c) => !attempted.has(`${c.providerId}:${c.modelId}`) && c.freeEligible === true
        );
        if (nextCandidate && onFallback) {
          onFallback({
            fromProviderId: candidate.providerId,
            toProviderId: nextCandidate.providerId,
            reason: err.errorCode || "PROVIDER_ERROR"
          });
        }
      }
    }

    throw (
      lastError ||
      new ProviderCallError(
        "All eligible free AI providers failed to answer this request.",
        503,
        "UNAVAILABLE",
        "PROVIDER_UNAVAILABLE"
      )
    );
  }
}
