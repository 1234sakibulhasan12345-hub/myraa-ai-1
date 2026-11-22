/**
 * Parses real Gradle, kotlinc, KSP, and AAPT2 build logs into structured
 * file/line/tool error objects for Error Viewer and AI Build Fixer.
 */

function normalizeBuildRelativePath(rawFile) {
  let clean = String(rawFile || "")
    .trim()
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/");

  // Strip temporary worker sandbox root (e.g. /tmp/myraa-build-job_xxx/app/...)
  const sandboxMarker = clean.match(/\/myraa-build-[^/]+\/(.+)$/);
  if (sandboxMarker) {
    return sandboxMarker[1];
  }
  const appIdx = clean.indexOf("/app/");
  if (appIdx !== -1) {
    return clean.slice(appIdx + 1);
  }
  const gradleIdx = clean.search(/\/(settings\.gradle\.kts|build\.gradle\.kts|gradle\.properties)$/);
  if (gradleIdx !== -1) {
    return clean.slice(gradleIdx + 1);
  }
  return clean.replace(/^\/+/, "");
}

export function parseGradleErrors(logText = "") {
  const lines = String(logText || "").split(/\r?\n/);
  const errors = [];
  const fallbackTaskErrors = [];
  const seen = new Set();

  function addError(item) {
    const key = `${item.file}:${item.line}:${item.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push(item);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. Kotlin compiler (kotlinc): e: file:///.../MainActivity.kt:14:9 Unresolved reference: Foo
    const kotlinMatch = line.match(
      /^([ew]):\s+(?:file:\/\/)?([^:\s][^:]*\.(?:kt|kts|java)):(\d+)(?::(\d+))?\s+(.+)$/i
    );
    if (kotlinMatch) {
      const level = kotlinMatch[1].toLowerCase() === "e" ? "ERROR" : "WARNING";
      if (level === "ERROR") {
        addError({
          file: normalizeBuildRelativePath(kotlinMatch[2]),
          line: Number(kotlinMatch[3]),
          column: kotlinMatch[4] ? Number(kotlinMatch[4]) : 1,
          severity: "ERROR",
          tool: "kotlinc",
          message: kotlinMatch[5].trim(),
          excerpt: lines.slice(i, Math.min(lines.length, i + 3)).join("\n")
        });
      }
      continue;
    }

    // 2. Gradle script / KSP / Groovy/KTS DSL errors: Build file '.../app/build.gradle.kts' line: 22
    const gradleFileLineMatch = line.match(
      /(?:Build file|Script)\s+'([^']+)'\s+line:\s*(\d+)/i
    );
    if (gradleFileLineMatch) {
      const nextMsg =
        lines[i + 1]?.trim() ||
        lines[i + 2]?.trim() ||
        "Gradle build script evaluation failed.";
      addError({
        file: normalizeBuildRelativePath(gradleFileLineMatch[1]),
        line: Number(gradleFileLineMatch[2]),
        column: 1,
        severity: "ERROR",
        tool: "gradle",
        message: nextMsg,
        excerpt: lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 4)).join("\n")
      });
      continue;
    }

    // 3. AAPT2 / XML resource errors: .../res/values/strings.xml:4: error: ... OR ERROR: ...: AAPT: ...
    const aaptMatch = line.match(
      /^(?:ERROR:\s*)?([^:\s][^:]+\.(?:xml|gradle|kts)):(\d+)(?::(\d+))?:\s*(?:AAPT:\s*)?(?:error:\s*)?(.+)$/i
    );
    if (aaptMatch && /error|aapt|failed|unexpected|attribute|resource/i.test(line)) {
      addError({
        file: normalizeBuildRelativePath(aaptMatch[1]),
        line: Number(aaptMatch[2]),
        column: aaptMatch[3] ? Number(aaptMatch[3]) : 1,
        severity: "ERROR",
        tool: aaptMatch[1].endsWith(".xml") ? "aapt2" : "gradle",
        message: aaptMatch[4].trim(),
        excerpt: lines.slice(i, Math.min(lines.length, i + 3)).join("\n")
      });
      continue;
    }

    // 4. Execution failed for task ':app:...' (fallback only if no granular errors found)
    const taskFailedMatch = line.match(/^>\s*Task\s+(:[^\s]+)\s+FAILED/i);
    if (taskFailedMatch) {
      const snippet = lines.slice(i, Math.min(lines.length, i + 5)).join("\n");
      fallbackTaskErrors.push({
        file: "app/build.gradle.kts",
        line: 1,
        column: 1,
        severity: "ERROR",
        tool: "gradle-task",
        message: `Task ${taskFailedMatch[1]} failed.`,
        excerpt: snippet
      });
      continue;
    }
  }

  // 5. Capture "* What went wrong:" section if no granular line errors were extracted
  if (errors.length === 0) {
    const wrongIdx = lines.findIndex((l) => l.includes("* What went wrong:"));
    if (wrongIdx !== -1) {
      const detailLines = [];
      for (let j = wrongIdx + 1; j < Math.min(lines.length, wrongIdx + 12); j++) {
        if (lines[j].startsWith("* Try:")) break;
        if (lines[j].trim()) detailLines.push(lines[j].trim());
      }
      if (detailLines.length > 0) {
        addError({
          file: "app/build.gradle.kts",
          line: 1,
          column: 1,
          severity: "ERROR",
          tool: "gradle",
          message: detailLines.join(" | "),
          excerpt: detailLines.join("\n")
        });
      }
    }
    if (errors.length === 0) {
      for (const fallbackItem of fallbackTaskErrors) {
        addError(fallbackItem);
      }
    }
  }

  return errors.slice(0, 25);
}
