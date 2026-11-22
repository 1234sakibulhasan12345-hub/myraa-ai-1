export class MyraaResponseEvaluator {
  evaluateSingle({ text = "", taskClassification = null, jsonMode = false } = {}) {
    const trimmed = String(text || "").trim();
    if (!trimmed) {
      return { valid: false, score: 0, reasons: ["Empty response from model"] };
    }

    if (/^<!doctype html|^<html/i.test(trimmed)) {
      return { valid: false, score: 0, reasons: ["Received raw HTML error page instead of model output"] };
    }

    if (jsonMode) {
      try {
        JSON.parse(trimmed);
      } catch {
        return { valid: false, score: 0.25, reasons: ["Response was expected in JSON format"] };
      }
    }

    let score = 0.6;
    const reasons = [];
    if (trimmed.length >= 40) score += 0.15;
    if (trimmed.length >= 160) score += 0.1;

    if (taskClassification?.taskType === "CODING_PROGRAMMING" && /```|\bfun\b|\bdef\b|\bclass\b|\bfunction\b|\bconst\b/.test(trimmed)) {
      score += 0.15;
    } else if (/\n[-*1-9]/.test(trimmed) || /\n#{1,3}\s/.test(trimmed)) {
      score += 0.1;
    }

    score = Math.min(1, Number(score.toFixed(2)));
    return { valid: true, score, reasons };
  }

  evaluateCollection(results = [], context = {}) {
    const evaluated = results.map((item) => ({
      ...item,
      evaluation: this.evaluateSingle({
        text: item.text,
        taskClassification: context.taskClassification,
        jsonMode: context.jsonMode
      })
    }));

    const valid = evaluated.filter((e) => e.evaluation.valid);
    let disagreementDetected = false;
    let disagreementSummary = "";

    if (valid.length >= 2) {
      // Heuristic check for explicit numeric or yes/no polarity divergence
      const firstLower = valid[0].text.toLowerCase();
      const secondLower = valid[1].text.toLowerCase();
      const hasNegationMismatch =
        (/\b(yes|recommended|safe|true|valid)\b/.test(firstLower) && /\b(not recommended|unsafe|false|invalid|never)\b/.test(secondLower)) ||
        (/\b(not recommended|unsafe|false|invalid|never)\b/.test(firstLower) && /\b(yes|recommended|safe|true|valid)\b/.test(secondLower));

      if (hasNegationMismatch) {
        disagreementDetected = true;
        disagreementSummary = "Initial specialist responses contained differing recommendations that require cross-review and synthesis.";
      }
    }

    return {
      evaluated,
      validCount: valid.length,
      bestResult: valid.sort((a, b) => b.evaluation.score - a.evaluation.score)[0] || null,
      disagreementDetected,
      disagreementSummary
    };
  }
}
