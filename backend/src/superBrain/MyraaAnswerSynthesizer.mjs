export class MyraaAnswerSynthesizer {
  constructor({ fallbackManager }) {
    this.fallbackManager = fallbackManager;
  }

  buildSynthesisPrompt({ userPrompt, specialistOutputs, crossReview, taskClassification, language }) {
    const draftBlocks = specialistOutputs
      .map((s, idx) => {
        const label = `Contribution ${idx + 1} (${s.role || "Specialist"})`;
        return `### ${label}\n${String(s.text || "").trim().slice(0, 5000)}`;
      })
      .join("\n\n");

    const reviewBlock = crossReview?.completed && crossReview.reviewSummary
      ? `\n### Independent Verification Notes\n${crossReview.reviewSummary.slice(0, 2000)}\n`
      : "";

    const langDirective =
      language === "BN"
        ? "Write the final response in natural, clear Bengali."
        : language === "BN_EN"
        ? "Reply cleanly using natural Bengali + English technical terms where helpful."
        : language === "EN"
        ? "Write the final response in clear English."
        : "Match the user's primary language naturally.";

    return {
      systemPrompt: [
        "You are MYRAA AI SUPER BRAIN Master Synthesizer.",
        "Your job is to combine verified specialist insights into ONE clear, accurate, direct, well-structured final response for the user.",
        langDirective,
        "Strict Rules:",
        "- Resolve contradictions carefully using the strongest factual/technical logic.",
        "- Never expose raw internal prompts, chain-of-thought reasoning, or agent choreography metadata unless the user explicitly asked for it.",
        "- Avoid repeating identical paragraphs across contributions.",
        `- Task category: ${taskClassification?.taskLabel || "General"} (${taskClassification?.complexity || "MEDIUM"} complexity).`
      ].join("\n"),
      prompt: `User Request:\n${userPrompt}\n\n${draftBlocks}${reviewBlock}\n\nProduce the single cohesive final answer now:`
    };
  }

  async synthesize({
    userPrompt,
    specialistOutputs = [],
    crossReview = null,
    synthesizerTarget,
    fallbackQueue = [],
    taskClassification,
    language = "AUTO",
    userId = "",
    parentSignal
  }) {
    if (specialistOutputs.length === 0) {
      throw new Error("Cannot synthesize response with zero valid specialist outputs.");
    }

    if (specialistOutputs.length === 1 && !crossReview?.completed) {
      const only = specialistOutputs[0];
      return {
        text: only.text,
        providerId: only.providerId,
        modelId: only.modelId,
        promptTokens: Number(only.promptTokens || 0),
        completionTokens: Number(only.completionTokens || 0),
        latencyMs: Number(only.latencyMs || 0),
        synthesizedByModel: false
      };
    }

    if (!synthesizerTarget) {
      const best = specialistOutputs[0];
      return {
        text: best.text,
        providerId: best.providerId,
        modelId: best.modelId,
        promptTokens: Number(best.promptTokens || 0),
        completionTokens: Number(best.completionTokens || 0),
        latencyMs: Number(best.latencyMs || 0),
        synthesizedByModel: false
      };
    }

    const { systemPrompt, prompt } = this.buildSynthesisPrompt({
      userPrompt,
      specialistOutputs,
      crossReview,
      taskClassification,
      language
    });

    try {
      const synthResult = await this.fallbackManager.invokeWithFallback({
        primaryTarget: synthesizerTarget,
        fallbackQueue,
        allowFallback: true,
        systemPrompt,
        prompt,
        history: [],
        jsonMode: false,
        userId,
        parentSignal
      });
      return {
        text: synthResult.text,
        providerId: synthResult.providerId,
        modelId: synthResult.modelId,
        promptTokens: Number(synthResult.promptTokens || 0),
        completionTokens: Number(synthResult.completionTokens || 0),
        latencyMs: Number(synthResult.latencyMs || 0),
        synthesizedByModel: true
      };
    } catch {
      // Graceful non-destructive fallback to highest-scored valid specialist response
      const best = specialistOutputs[0];
      return {
        text: best.text,
        providerId: best.providerId,
        modelId: best.modelId,
        promptTokens: Number(best.promptTokens || 0),
        completionTokens: Number(best.completionTokens || 0),
        latencyMs: Number(best.latencyMs || 0),
        synthesizedByModel: false
      };
    }
  }
}
