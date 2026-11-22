import crypto from "node:crypto";

export class MyraaMultiAiCoordinator {
  constructor({ fallbackManager, evaluator, synthesizer, maxParallelRequests = 3, dedupTtlMs = 4000 }) {
    this.fallbackManager = fallbackManager;
    this.evaluator = evaluator;
    this.synthesizer = synthesizer;
    this.maxParallelRequests = maxParallelRequests;
    this.dedupTtlMs = dedupTtlMs;
    this.inFlight = new Map();
    this.recentCache = new Map();
  }

  _buildCacheKey({ userId, mode, prompt, preferredProviderId, preferredModelId, history }) {
    const tail = Array.isArray(history) ? history.slice(-2).map((m) => `${m.role}:${m.content?.slice(0, 120)}`).join("|") : "";
    return crypto
      .createHash("sha256")
      .update(`${userId}::${mode}::${preferredProviderId}::${preferredModelId}::${prompt.trim()}::${tail}`)
      .digest("hex");
  }

  async coordinate({
    userId = "",
    prompt,
    systemPrompt = "",
    history = [],
    language = "AUTO",
    jsonMode = false,
    allowFallback = true,
    taskClassification,
    routingPlan,
    sessionLog,
    onPhase,
    parentSignal
  }) {
    const cacheKey = this._buildCacheKey({
      userId,
      mode: routingPlan.mode,
      prompt,
      preferredProviderId: routingPlan.primary?.providerId || "",
      preferredModelId: routingPlan.primary?.modelId || "",
      history
    });

    const cached = this.recentCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      sessionLog.markDeduplicated();
      onPhase?.({ status: "Completed", activity: sessionLog.finalize("Completed") });
      return {
        ...cached.value,
        activity: {
          ...cached.value.activity,
          collaborationSummary: {
            ...cached.value.activity.collaborationSummary,
            deduplicated: true
          }
        }
      };
    }

    if (this.inFlight.has(cacheKey)) {
      const sharedResult = await this.inFlight.get(cacheKey);
      return {
        ...sharedResult,
        activity: {
          ...sharedResult.activity,
          collaborationSummary: {
            ...sharedResult.activity.collaborationSummary,
            deduplicated: true
          }
        }
      };
    }

    const workPromise = this._executePlan({
      userId,
      prompt,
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
    })
      .then((res) => {
        if (this.dedupTtlMs > 0) {
          this.recentCache.set(cacheKey, {
            expiresAt: Date.now() + this.dedupTtlMs,
            value: res
          });
          if (this.recentCache.size > 64) {
            const oldestKey = this.recentCache.keys().next().value;
            this.recentCache.delete(oldestKey);
          }
        }
        return res;
      })
      .finally(() => {
        this.inFlight.delete(cacheKey);
      });

    this.inFlight.set(cacheKey, workPromise);
    return workPromise;
  }

  _buildLanguageSystemDirective(language) {
    if (language === "BN") return "Respond clearly in natural Bengali script.";
    if (language === "BN_EN") return "Respond cleanly in Bengali mixed with English technical terms where helpful.";
    if (language === "EN") return "Respond clearly in English.";
    return "Respond naturally in the user's preferred language.";
  }

  async _executePlan({
    userId,
    prompt,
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
  }) {
    const specialistsPlanned = (routingPlan.specialists || []).slice(0, this.maxParallelRequests);
    const langDirective = this._buildLanguageSystemDirective(language);
    const baseSystemPrompt = [
      systemPrompt || "You are MYRAA AI SUPER BRAIN engineering and intelligence assistant.",
      langDirective
    ]
      .filter(Boolean)
      .join("\n");

    sessionLog.recordStage(
      "Consulting AI",
      specialistsPlanned.length > 1
        ? `Consulting ${specialistsPlanned.length} specialized free models in parallel.`
        : `Consulting ${routingPlan.primary.providerName} (${routingPlan.primary.modelId}).`
    );
    onPhase?.({ status: "Consulting AI", activity: sessionLog.snapshot() });

    const isMulti = specialistsPlanned.length > 1;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;

    let specialistCalls;
    if (!isMulti) {
      // Single primary invocation (with fallback queue enabled if allowFallback)
      const single = specialistsPlanned[0] || routingPlan.primary;
      const result = await this.fallbackManager.invokeWithFallback({
        primaryTarget: single,
        fallbackQueue: routingPlan.fallbackQueue,
        allowFallback,
        systemPrompt: baseSystemPrompt,
        prompt,
        history,
        jsonMode,
        userId,
        parentSignal,
        onFallback: (fb) => sessionLog.recordFallback(fb)
      });
      totalPromptTokens += Number(result.promptTokens || 0);
      totalCompletionTokens += Number(result.completionTokens || 0);
      sessionLog.addSpecialistResult({
        providerId: result.providerId,
        providerName: result.providerId,
        modelId: result.modelId,
        role: single.role || "Primary Model",
        task: single.task || "Primary response",
        status: "SUCCESS",
        latencyMs: result.latencyMs,
        fallbackUsed: result.fallbackUsed
      });
      specialistCalls = [{ ...result, role: single.role || "Primary Model" }];
    } else {
      // Parallel multi-specialist calls (capped by maxParallelRequests)
      const settled = await Promise.allSettled(
        specialistsPlanned.map(async (spec, index) => {
          const specPrompt =
            index === 0
              ? baseSystemPrompt
              : `${baseSystemPrompt}\nYour role: ${spec.role}. Focus: ${spec.task}. Provide concise, high-signal technical findings and avoid fluff.`;
          const res = await this.fallbackManager.invokeWithFallback({
            primaryTarget: spec,
            fallbackQueue: routingPlan.fallbackQueue.filter((q) => q.providerId !== spec.providerId),
            allowFallback: index === 0 ? allowFallback : false,
            systemPrompt: specPrompt,
            prompt,
            history: index === 0 ? history : history.slice(-4),
            jsonMode: false,
            userId,
            parentSignal,
            onFallback: (fb) => sessionLog.recordFallback(fb)
          });
          return { res, spec };
        })
      );

      specialistCalls = [];
      let lastErr = null;
      for (let i = 0; i < settled.length; i += 1) {
        const outcome = settled[i];
        const planned = specialistsPlanned[i];
        if (outcome.status === "fulfilled") {
          const { res, spec } = outcome.value;
          totalPromptTokens += Number(res.promptTokens || 0);
          totalCompletionTokens += Number(res.completionTokens || 0);
          sessionLog.addSpecialistResult({
            providerId: res.providerId,
            providerName: spec.providerName,
            modelId: res.modelId,
            role: spec.role,
            task: spec.task,
            status: "SUCCESS",
            latencyMs: res.latencyMs,
            fallbackUsed: res.fallbackUsed
          });
          specialistCalls.push({ ...res, role: spec.role });
        } else {
          lastErr = outcome.reason;
          sessionLog.addSpecialistResult({
            providerId: planned.providerId,
            providerName: planned.providerName,
            modelId: planned.modelId,
            role: planned.role,
            task: planned.task,
            status: "FAILED",
            latencyMs: 0,
            fallbackUsed: false,
            errorMessage: outcome.reason?.message || "Specialist failed"
          });
        }
      }

      if (specialistCalls.length === 0) {
        throw lastErr || new Error("All specialist AI calls failed.");
      }
    }

    // Evaluate outputs
    const evaluation = this.evaluator.evaluateCollection(specialistCalls, {
      taskClassification,
      jsonMode
    });
    const validOutputs = evaluation.evaluated.filter((e) => e.evaluation.valid);
    const rankedOutputs = validOutputs.length > 0
      ? [...validOutputs].sort((a, b) => b.evaluation.score - a.evaluation.score)
      : specialistCalls;

    // Cross-review stage when planner selected a reviewer and >=1 output exists
    let crossReviewResult = {
      completed: false,
      reviewerProviderId: "",
      reviewerModelId: "",
      disagreementDetected: evaluation.disagreementDetected,
      reviewSummary: evaluation.disagreementSummary
    };

    const shouldRunReviewer =
      Boolean(routingPlan.reviewer) &&
      !jsonMode &&
      (routingPlan.collaborationStrategy === "SINGLE_WITH_REVIEW" ||
        routingPlan.collaborationStrategy === "MULTI_DUAL" ||
        routingPlan.collaborationStrategy === "MULTI_DEEP");

    if (shouldRunReviewer && rankedOutputs.length > 0) {
      sessionLog.recordStage(
        "Reviewing",
        `Cross-reviewing response accuracy with ${routingPlan.reviewer.providerName} (${routingPlan.reviewer.modelId}).`
      );
      onPhase?.({ status: "Reviewing", activity: sessionLog.snapshot() });

      try {
        const draftSummary = rankedOutputs
          .slice(0, 2)
          .map((d, idx) => `Draft ${idx + 1} (${d.role}):\n${String(d.text || "").slice(0, 2500)}`)
          .join("\n\n");

        const reviewCall = await this.fallbackManager.executeWithTimeout({
          providerId: routingPlan.reviewer.providerId,
          modelId: routingPlan.reviewer.modelId,
          systemPrompt:
            "You are an independent peer reviewer for MYRAA AI SUPER BRAIN. Compare the draft response(s) against the user request for correctness, security, and omissions. Output short JSON: {\"disagreementDetected\": boolean, \"summary\": \"1-3 concise sentences of factual fixes or confirmation\"}.",
          prompt: `User request:\n${prompt}\n\n${draftSummary}`,
          history: [],
          jsonMode: false,
          userId,
          maxTokens: 320,
          parentSignal
        });
        totalPromptTokens += Number(reviewCall.promptTokens || 0);
        totalCompletionTokens += Number(reviewCall.completionTokens || 0);

        let parsedReview = null;
        try {
          const jsonMatch = String(reviewCall.text || "").match(/\{[\s\S]*\}/);
          if (jsonMatch) parsedReview = JSON.parse(jsonMatch[0]);
        } catch {
          parsedReview = null;
        }

        crossReviewResult = {
          completed: true,
          reviewerProviderId: reviewCall.providerId,
          reviewerModelId: reviewCall.modelId,
          disagreementDetected: Boolean(parsedReview?.disagreementDetected ?? evaluation.disagreementDetected),
          reviewSummary: String(parsedReview?.summary || reviewCall.text || "").trim().slice(0, 600)
        };
      } catch {
        // Non-fatal: continue with synthesis or best draft
        crossReviewResult = {
          completed: false,
          reviewerProviderId: routingPlan.reviewer.providerId,
          reviewerModelId: routingPlan.reviewer.modelId,
          disagreementDetected: evaluation.disagreementDetected,
          reviewSummary: evaluation.disagreementSummary || "Peer review skipped due to upstream timeout."
        };
      }

      sessionLog.setCrossReview(crossReviewResult);
    }

    // Synthesis stage when >1 output OR cross-review produced active notes
    let finalOutput;
    const needsSynthesis =
      rankedOutputs.length > 1 ||
      (crossReviewResult.completed && Boolean(crossReviewResult.reviewSummary));

    if (needsSynthesis) {
      sessionLog.recordStage(
        "Synthesizing",
        "Combining verified AI insights into one coherent final answer."
      );
      onPhase?.({ status: "Synthesizing", activity: sessionLog.snapshot() });

      finalOutput = await this.synthesizer.synthesize({
        userPrompt: prompt,
        specialistOutputs: rankedOutputs,
        crossReview: crossReviewResult,
        synthesizerTarget: routingPlan.synthesizer || routingPlan.primary,
        fallbackQueue: routingPlan.fallbackQueue,
        taskClassification,
        language,
        userId,
        parentSignal
      });
      totalPromptTokens += Number(finalOutput.promptTokens || 0);
      totalCompletionTokens += Number(finalOutput.completionTokens || 0);
    } else {
      const only = rankedOutputs[0];
      finalOutput = {
        text: only.text,
        providerId: only.providerId,
        modelId: only.modelId,
        promptTokens: Number(only.promptTokens || 0),
        completionTokens: Number(only.completionTokens || 0),
        latencyMs: Number(only.latencyMs || 0),
        synthesizedByModel: false
      };
    }

    sessionLog.setFinalModel({
      providerId: finalOutput.providerId,
      providerName: finalOutput.providerId,
      modelId: finalOutput.modelId
    });

    const finalActivity = sessionLog.finalize("Completed");
    onPhase?.({ status: "Completed", activity: finalActivity });

    return {
      providerId: finalOutput.providerId,
      modelId: finalOutput.modelId,
      text: finalOutput.text,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      latencyMs: finalActivity.collaborationSummary.totalLatencyMs,
      fallbackUsed: finalActivity.fallbackStatus.triggered,
      fallbackFromProviderId: finalActivity.fallbackStatus.attempts[0]?.fromProviderId || "",
      activity: finalActivity
    };
  }
}
