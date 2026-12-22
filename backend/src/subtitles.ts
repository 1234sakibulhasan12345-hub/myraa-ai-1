import fs from "fs";
import path from "path";
import { assertInsideDirectory } from "./providers/errors";

export interface ScenePrompt {
  index: number;
  prompt: string;
  durationSec: number;
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, "0");
}

function pad3(n: number): string {
  return String(Math.floor(n)).padStart(3, "0");
}

export function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  if (ms === 1000) {
    return formatSrtTimestamp(Math.floor(safe) + 1);
  }
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)},${pad3(ms)}`;
}

/**
 * Splits narration text (Bengali or English) into balanced SRT subtitle cues.
 * Handles Bengali danda (`।`), standard punctuation, and newlines cleanly.
 */
export function buildSrtContent(narrationText: string, totalDurationSec: number): string {
  const cleaned = narrationText
    .replace(/\r\n/g, "\n")
    .split(/[\n।.!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (cleaned.length === 0) {
    return "";
  }

  // Group very short fragments and cap individual cue length for mobile readability
  const cues: string[] = [];
  for (const seg of cleaned) {
    if (seg.length <= 68) {
      cues.push(seg);
    } else {
      const words = seg.split(/\s+/);
      let current = "";
      for (const word of words) {
        if ((current + " " + word).trim().length > 64 && current) {
          cues.push(current.trim());
          current = word;
        } else {
          current = (current + " " + word).trim();
        }
      }
      if (current.trim()) cues.push(current.trim());
    }
  }

  const safeTotal = Math.max(cues.length * 1.2, totalDurationSec);
  const weights = cues.map((c) => Math.max(6, c.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let cursor = 0;
  const blocks: string[] = [];
  for (let i = 0; i < cues.length; i++) {
    const slice = (weights[i] / totalWeight) * safeTotal;
    const start = cursor;
    const end = i === cues.length - 1 ? safeTotal : Math.min(safeTotal, cursor + slice);
    cursor = end;
    blocks.push(`${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${cues[i]}\n`);
  }

  return blocks.join("\n");
}

export function writeSrtFileConfined(
  workDir: string,
  outputPath: string,
  narrationText: string,
  totalDurationSec: number
): string | undefined {
  const content = buildSrtContent(narrationText, totalDurationSec);
  if (!content) return undefined;
  const safeOut = assertInsideDirectory(workDir, outputPath);
  fs.mkdirSync(path.dirname(safeOut), { recursive: true });
  fs.writeFileSync(safeOut, content, "utf8");
  return safeOut;
}

/**
 * Extracts structured scene prompts from a Firestore script's visualPrompts or sceneBreakdown.
 */
export function buildScenePlan(params: {
  title: string;
  visualPrompts?: string;
  sceneBreakdown?: string;
  isShort: boolean;
  targetDurationSec: number;
  maxScenes?: number;
}): ScenePrompt[] {
  const maxScenes = params.maxScenes ?? (params.isShort ? 5 : 8);
  const source = (params.visualPrompts || params.sceneBreakdown || "").trim();
  const lines = source
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\-\*\d.)\s]+/, "").trim())
    .filter((l) => l.length >= 12)
    .slice(0, maxScenes);

  const prompts =
    lines.length > 0
      ? lines
      : [
          `Dynamic cinematic opening visual representing: ${params.title}`,
          `Detailed explanatory visual illustrating key concepts of: ${params.title}`,
          `Clean inspiring closing frame summarizing: ${params.title}`,
        ].slice(0, maxScenes);

  const perScene = Math.max(4, Math.min(12, Math.round(params.targetDurationSec / prompts.length)));
  return prompts.map((prompt, index) => ({
    index,
    prompt,
    durationSec: perScene,
  }));
}
