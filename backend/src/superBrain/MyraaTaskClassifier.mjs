export const TASK_CATEGORIES = {
  GENERAL_CONVERSATION: {
    id: "GENERAL_CONVERSATION",
    label: "General conversation"
  },
  CODING_PROGRAMMING: {
    id: "CODING_PROGRAMMING",
    label: "Coding and programming"
  },
  COMPLEX_REASONING: {
    id: "COMPLEX_REASONING",
    label: "Complex reasoning"
  },
  RESEARCH_INFO: {
    id: "RESEARCH_INFO",
    label: "Research and information gathering"
  },
  CREATIVE_WRITING: {
    id: "CREATIVE_WRITING",
    label: "Creative writing"
  },
  TRANSLATION: {
    id: "TRANSLATION",
    label: "Translation"
  },
  MATHEMATICS: {
    id: "MATHEMATICS",
    label: "Mathematics"
  },
  TECHNICAL_TROUBLESHOOTING: {
    id: "TECHNICAL_TROUBLESHOOTING",
    label: "Technical troubleshooting"
  },
  SUMMARIZATION: {
    id: "SUMMARIZATION",
    label: "Summarization"
  },
  IMAGE_UNDERSTANDING: {
    id: "IMAGE_UNDERSTANDING",
    label: "Image understanding"
  },
  DOCUMENT_ANALYSIS: {
    id: "DOCUMENT_ANALYSIS",
    label: "Document analysis"
  }
};

export class MyraaTaskClassifier {
  classify({ prompt = "", history = [], hasImage = false, hasDocument = false, language = "AUTO" } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    const lower = cleanPrompt.toLowerCase();
    const wordCount = cleanPrompt ? cleanPrompt.split(/\s+/).length : 0;
    const totalChars = cleanPrompt.length + (Array.isArray(history) ? history.reduce((acc, m) => acc + String(m?.content || "").length, 0) : 0);

    const requiresVision =
      Boolean(hasImage) ||
      /\b(image|photo|picture|screenshot|diagram|chart|ocr|visual|ছবি|স্ক্রিনশট)\b/i.test(cleanPrompt);

    const requiresDocument =
      Boolean(hasDocument) ||
      /\b(document|pdf|contract|report|transcript|whitepaper|specification|analyze this text|ডকুমেন্ট)\b/i.test(cleanPrompt) ||
      cleanPrompt.length > 2600;

    const isTranslation =
      /\b(translate|translation|into bengali|into bangla|into english|into hindi|অনুবাদ|বাংলায় লেখ|বাংলা করো|ইংরেজিতে লেখ)\b/i.test(cleanPrompt);

    const isMath =
      /\b(calculate|equation|integral|derivative|matrix|probability|theorem|proof|algebra|calculus|geometry|solve for|factorial|polynomial)\b/i.test(cleanPrompt) ||
      /[=^+\-*/]{2,}|\d+\s*[\^+\-*/]\s*\d+\s*=/.test(cleanPrompt);

    const isTroubleshooting =
      /\b(error|exception|stack trace|traceback|crash|bug|fix|debug|fails|failing|401|403|404|429|500|502|503|cors|timeout|not working|broken|compile failed)\b/i.test(cleanPrompt);

    const isCoding =
      /\b(code|kotlin|typescript|javascript|python|java|rust|golang|sql|html|css|react|compose|gradle|api|endpoint|function|class|refactor|algorithm|unit test|regex|docker|kubernetes)\b/i.test(cleanPrompt) ||
      /```[\s\S]*```/.test(cleanPrompt);

    const isSummary =
      /\b(summarize|summary|tldr|tl;dr|key points|bullet points|briefly explain|condense|সারসংক্ষেপ)\b/i.test(cleanPrompt);

    const isCreative =
      /\b(story|poem|essay|script|novel|tagline|slogan|creative|lyrics|dialogue|haiku|কবিতা|গল্প)\b/i.test(cleanPrompt);

    const isResearch =
      /\b(compare|comparison|research|overview|history of|pros and cons|market analysis|architecture trade-?offs|survey|in depth)\b/i.test(cleanPrompt);

    const isComplexReasoning =
      /\b(architecture|design a system|step-by-step|trade-?off|evaluate|critique|strategy|security audit|threat model|multi-step|deduce|paradox|root cause)\b/i.test(cleanPrompt);

    let category = TASK_CATEGORIES.GENERAL_CONVERSATION;
    if (requiresVision) {
      category = TASK_CATEGORIES.IMAGE_UNDERSTANDING;
    } else if (requiresDocument && !isCoding) {
      category = TASK_CATEGORIES.DOCUMENT_ANALYSIS;
    } else if (isTranslation) {
      category = TASK_CATEGORIES.TRANSLATION;
    } else if (isMath) {
      category = TASK_CATEGORIES.MATHEMATICS;
    } else if (isTroubleshooting) {
      category = TASK_CATEGORIES.TECHNICAL_TROUBLESHOOTING;
    } else if (isCoding) {
      category = TASK_CATEGORIES.CODING_PROGRAMMING;
    } else if (isSummary) {
      category = TASK_CATEGORIES.SUMMARIZATION;
    } else if (isCreative) {
      category = TASK_CATEGORIES.CREATIVE_WRITING;
    } else if (isResearch) {
      category = TASK_CATEGORIES.RESEARCH_INFO;
    } else if (isComplexReasoning) {
      category = TASK_CATEGORIES.COMPLEX_REASONING;
    }

    const requiresSecurityReview =
      /\b(auth|authentication|oauth|jwt|token|encrypt|decrypt|vault|security|vulnerability|xss|sql injection|csrf|password|secret)\b/i.test(cleanPrompt);

    const isHighStakesAccuracy =
      requiresSecurityReview ||
      category.id === TASK_CATEGORIES.MATHEMATICS.id ||
      category.id === TASK_CATEGORIES.TECHNICAL_TROUBLESHOOTING.id ||
      category.id === TASK_CATEGORIES.COMPLEX_REASONING.id;

    let complexityScore = 0;
    if (wordCount >= 18) complexityScore += 1;
    if (wordCount >= 45 || cleanPrompt.length > 500) complexityScore += 1;
    if (isComplexReasoning || isResearch || requiresSecurityReview) complexityScore += 2;
    if (isCoding || isTroubleshooting || isMath || requiresDocument) complexityScore += 1;
    if (Array.isArray(history) && history.length >= 4) complexityScore += 1;
    if (/\band\b.*\band\b|compare|versus|vs\.?|multiple|production|scalable/i.test(lower)) {
      complexityScore += 1;
    }

    let complexity = "LOW";
    if (complexityScore >= 3) {
      complexity = "HIGH";
    } else if (complexityScore >= 1 || isCoding || isMath || isTroubleshooting || isResearch) {
      complexity = "MEDIUM";
    }

    const requiresLongContext = totalChars > 12000;

    return {
      taskType: category.id,
      taskLabel: category.label,
      complexity,
      requiresVision,
      requiresLongContext,
      requiresSecurityReview,
      isHighStakesAccuracy,
      preferredLanguage: language || "AUTO",
      estimatedInputTokens: Math.ceil(totalChars / 4),
      summary: `${category.label} (${complexity} complexity)`
    };
  }
}
