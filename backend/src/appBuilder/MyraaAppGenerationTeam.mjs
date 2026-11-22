import { ProviderCallError } from "../aiProviders.mjs";
import { redactSecrets } from "../superBrain/MyraaCollaborationLogger.mjs";
import { MyraaProjectIntegrationEngine } from "./MyraaProjectIntegrationEngine.mjs";

export const TEAM_ROLES = [
  { id: "ai_architect", label: "AI Architect", specialty: "Architecture, screen map, Gradle & dependency plan" },
  { id: "ui_developer", label: "UI Developer", specialty: "Jetpack Compose Material 3 screens & Theme" },
  { id: "android_developer", label: "Android Developer", specialty: "MainActivity, State/ViewModels & navigation" },
  { id: "backend_developer", label: "Backend Developer", specialty: "Firebase, Manifest, Gradle config & strings" },
  { id: "security_reviewer", label: "Security Reviewer", specialty: "Permissions, auth, Play safety & secret scan" },
  { id: "code_reviewer", label: "Code Reviewer", specialty: "Import verification, Compose & Kotlin consistency" }
];

function stripMarkdownFence(text) {
  const clean = String(text || "").trim();
  const fenced = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fenced ? fenced[1].trim() : clean;
}

export function parseStructuredJsonResponse(rawText) {
  const candidates = [stripMarkdownFence(rawText), String(rawText || "").trim()];
  const braceStart = String(rawText || "").indexOf("{");
  const braceEnd = String(rawText || "").lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    candidates.push(String(rawText).slice(braceStart, braceEnd + 1));
  }

  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function extractGeneratedFilesFromAi(rawText) {
  const jsonObj = parseStructuredJsonResponse(rawText);
  if (jsonObj && Array.isArray(jsonObj.files)) {
    return {
      summary: String(jsonObj.summary || jsonObj.changePlanSummary || ""),
      architecturePlan: jsonObj.architecturePlan || jsonObj,
      files: jsonObj.files
        .filter((f) => f && typeof f.path === "string" && typeof f.content === "string")
        .map((f) => ({ path: f.path.trim(), content: f.content })),
      reviewNotes: Array.isArray(jsonObj.reviewNotes) ? jsonObj.reviewNotes.map(String) : [],
      securityNotes: Array.isArray(jsonObj.securityNotes) ? jsonObj.securityNotes.map(String) : []
    };
  }

  // Fallback parser for fenced code blocks labeled with file path
  const files = [];
  const blockRe = /(?:\/\/|#|<!--)\s*path:\s*([^\n\r>]+)(?:-->)?\s*\n```[a-zA-Z0-9]*\n([\s\S]*?)```/gi;
  let match;
  while ((match = blockRe.exec(String(rawText || ""))) !== null) {
    files.push({ path: match[1].trim(), content: match[2] });
  }
  return {
    summary: "",
    architecturePlan: null,
    files,
    reviewNotes: [],
    securityNotes: []
  };
}

export class MyraaAppGenerationTeam {
  constructor({ masterOrchestrator, projectStore, integrationEngine } = {}) {
    this.masterOrchestrator = masterOrchestrator;
    this.projectStore = projectStore;
    this.integrationEngine = integrationEngine || new MyraaProjectIntegrationEngine();
  }

  _selectEligibleRoleAssignments({ userId }) {
    // Strictly FREE-FIRST & verified/connected eligible models only
    const freeModels = this.masterOrchestrator.modelRegistry.getModels({
      userId,
      includePaid: false
    });
    const available = freeModels.filter((m) => m.availability === "AVAILABLE");

    if (available.length === 0) {
      throw new ProviderCallError(
        "No verified free AI provider key is connected. Connect at least one free provider (e.g. Groq, Gemini, Mistral, OpenRouter Free) in AI Providers before running MYRAA AI Studio.",
        503,
        "MISSING_API_KEY",
        "CONFIGURATION_ERROR"
      );
    }

    // Group best model per provider to distribute roles cleanly across distinct free providers
    const byProvider = new Map();
    for (const model of available) {
      const existing = byProvider.get(model.providerId);
      if (!existing || model.capabilities?.coding) {
        byProvider.set(model.providerId, model);
      }
    }
    const distinctTargets = Array.from(byProvider.values()).map((m) => ({
      providerId: m.providerId,
      providerName: m.providerName,
      modelId: m.modelId,
      freeEligible: true
    }));

    // Assign roles round-robin across available distinct free providers, keeping fallback queue ready
    const assignments = {};
    TEAM_ROLES.forEach((role, idx) => {
      const target = distinctTargets[idx % distinctTargets.length];
      assignments[role.id] = {
        ...role,
        target,
        fallbackQueue: distinctTargets.filter(
          (t) => !(t.providerId === target.providerId && t.modelId === target.modelId)
        )
      };
    });

    return { assignments, distinctTargets };
  }

  async _invokeTeamRole({ roleAssignment, userId, systemPrompt, prompt, jsonMode = true, signal }) {
    const started = Date.now();
    const res = await this.masterOrchestrator.fallbackManager.invokeWithFallback({
      primaryTarget: roleAssignment.target,
      fallbackQueue: roleAssignment.fallbackQueue,
      allowFallback: true,
      systemPrompt,
      prompt,
      jsonMode,
      userId,
      timeoutMs: 35_000,
      parentSignal: signal
    });
    return {
      roleId: roleAssignment.id,
      roleLabel: roleAssignment.label,
      providerId: res.providerId,
      modelId: res.modelId,
      fallbackUsed: Boolean(res.fallbackUsed),
      latencyMs: Date.now() - started,
      text: res.text
    };
  }

  async generateOrUpdateApp({
    userId,
    projectId,
    prompt,
    mode = "AUTO", // "CREATE" | "MODIFY" | "AUTO"
    onProgress,
    signal
  }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      throw new ProviderCallError("App description or change prompt is required.", 400, "INVALID_REQUEST", "CONFIGURATION_ERROR");
    }

    const project = this.projectStore.getProject(userId, projectId);
    const isIncremental =
      mode === "MODIFY" ||
      (mode === "AUTO" && (project.snapshots.length > 1 || project.files.length > 8 || project.architecturePlan !== null));

    const { assignments } = this._selectEligibleRoleAssignments({ userId });
    const pkg = project.packageName;
    const pkgPath = pkg.replace(/\./g, "/");
    const roleTrace = [];

    const emitStage = (stage, activeRole = null, message = "") => {
      onProgress?.({
        stage,
        mode: isIncremental ? "INCREMENTAL_UPDATE" : "NEW_APP",
        activeRole,
        message,
        roles: roleTrace.map((r) => ({ ...r }))
      });
    };

    emitStage("PLANNING", "AI Architect", "AI Architect analyzing prompt and designing Android project plan...");

    // Stage 1: AI Architect creates spec + explicit file plan
    const existingManifestSummary = project.files.map((f) => `${f.path} (${f.content.length} bytes)`).join("\n");
    const architectPrompt = isIncremental
      ? `Project Name: ${project.name}
Package Name: ${pkg}
SDK: compileSdk=${project.compileSdk}, minSdk=${project.minSdk}, targetSdk=${project.targetSdk}, Kotlin=${project.kotlinVersion}
Existing Workspace Files:
${existingManifestSummary}

User Requested Incremental Change:
"${cleanPrompt}"

Return ONLY valid JSON with this schema:
{
  "summary": "short change plan summary",
  "targetFilesToModifyOrCreate": ["app/src/main/java/${pkgPath}/..."],
  "filesToKeepUnchanged": ["settings.gradle.kts"],
  "newDependencies": [],
  "permissionsNeeded": [],
  "uiPlan": "concise Jetpack Compose UI plan",
  "logicPlan": "concise ViewModel/state plan",
  "backendPlan": "concise Firebase/Manifest/Gradle changes"
}`
      : `Design a real, compilable Android Kotlin + Jetpack Compose app.
Project Name: ${project.name}
Package Name: ${pkg}
Java Package Path: app/src/main/java/${pkgPath}
SDK: compileSdk=${project.compileSdk}, minSdk=${project.minSdk}, targetSdk=${project.targetSdk}, Kotlin=${project.kotlinVersion}, AGP=${project.agpVersion}

User Request:
"${cleanPrompt}"

Return ONLY valid JSON:
{
  "summary": "app architecture summary",
  "screens": ["MainScreen", "..."],
  "uiFiles": ["app/src/main/java/${pkgPath}/ui/Theme.kt", "app/src/main/java/${pkgPath}/ui/AppScreens.kt"],
  "logicFiles": ["app/src/main/java/${pkgPath}/MainActivity.kt", "app/src/main/java/${pkgPath}/MainViewModel.kt"],
  "backendFiles": ["app/src/main/AndroidManifest.xml", "app/build.gradle.kts"],
  "dependencies": ["androidx.compose.material:material-icons-extended"],
  "permissions": ["android.permission.INTERNET"],
  "uiPlan": "Material 3 dark/light UI specification",
  "logicPlan": "State management & navigation specification",
  "backendPlan": "Manifest, dependencies & Firebase/API template specification"
}`;

    const archRes = await this._invokeTeamRole({
      roleAssignment: assignments.ai_architect,
      userId,
      systemPrompt:
        "You are the Lead Android AI Architect for MYRAA AI Studio. Always reply with clean JSON only, targeting Kotlin + Jetpack Compose + Material 3 + compileSdk 36.",
      prompt: architectPrompt,
      jsonMode: true,
      signal
    });
    const archPlan = parseStructuredJsonResponse(archRes.text) || {
      summary: cleanPrompt.slice(0, 180),
      uiPlan: cleanPrompt,
      logicPlan: cleanPrompt,
      backendPlan: "Standard Compose dependencies & INTERNET permission"
    };
    roleTrace.push({
      roleId: "ai_architect",
      roleLabel: "AI Architect",
      providerId: archRes.providerId,
      modelId: archRes.modelId,
      status: "COMPLETED",
      latencyMs: archRes.latencyMs,
      summary: String(archPlan.summary || "Architecture plan ready")
    });
    emitStage("BUILDING_CODE", "UI Developer / Android Developer / Backend Developer", "Dispatching specialist coding models...");

    // Provide truncated existing file context in incremental mode
    const contextFilesBlock = isIncremental
      ? project.files
          .filter((f) => f.path.endsWith(".kt") || f.path.endsWith(".xml") || f.path === "app/build.gradle.kts")
          .slice(0, 8)
          .map((f) => `--- ${f.path} ---\n${f.content.slice(0, 4500)}`)
          .join("\n\n")
      : "";

    // Stage 2: UI Developer, Android Developer, Backend Developer execute in parallel
    const uiTask = this._invokeTeamRole({
      roleAssignment: assignments.ui_developer,
      userId,
      systemPrompt:
        "You are the Jetpack Compose UI Developer. Return ONLY valid JSON `{ \"summary\": \"...\", \"files\": [{ \"path\": \"...\", \"content\": \"...\" }] }`. Write complete compilable Kotlin Compose Material 3 code with exact package and imports. Never include API keys or secrets.",
      prompt: `App: ${project.name} | Package: ${pkg} | Target dir: app/src/main/java/${pkgPath}/ui/
Architect UI Plan: ${JSON.stringify(archPlan)}
User Prompt: ${cleanPrompt}
${contextFilesBlock ? `Existing Context:\n${contextFilesBlock}` : ""}
Generate clean Material 3 Jetpack Compose UI files (and do NOT duplicate MainActivity.kt here; keep MainActivity.kt to Android Developer).`,
      jsonMode: true,
      signal
    });

    const androidTask = this._invokeTeamRole({
      roleAssignment: assignments.android_developer,
      userId,
      systemPrompt:
        "You are the Android Kotlin Developer. Return ONLY valid JSON `{ \"summary\": \"...\", \"files\": [{ \"path\": \"...\", \"content\": \"...\" }] }`. Implement MainActivity.kt and Kotlin state/ViewModel files using standard AndroidX & Compose libraries already in app/build.gradle.kts (avoid unreleased alpha APIs). Never hardcode secrets.",
      prompt: `App: ${project.name} | Package: ${pkg} | Target dir: app/src/main/java/${pkgPath}/
Architect Logic Plan: ${JSON.stringify(archPlan)}
User Prompt: ${cleanPrompt}
${contextFilesBlock ? `Existing Context:\n${contextFilesBlock}` : ""}
Generate MainActivity.kt (calling MaterialTheme / screen composable) and state logic files.`,
      jsonMode: true,
      signal
    });

    const backendTask = this._invokeTeamRole({
      roleAssignment: assignments.backend_developer,
      userId,
      systemPrompt:
        "You are the Android Backend & Gradle Configuration Developer. Return ONLY valid JSON `{ \"summary\": \"...\", \"files\": [{ \"path\": \"...\", \"content\": \"...\" }] }`. Provide AndroidManifest.xml, strings.xml, and app/build.gradle.kts (using AGP 9.1.1 / compileSdk 36 / minSdk 24 / Compose BOM 2024.09.00) plus Firebase or API config templates if requested, with ZERO hardcoded keys or forbidden Gradle exec() calls.",
      prompt: `App: ${project.name} | Package: ${pkg}
SDK Config: compileSdk=${project.compileSdk}, minSdk=${project.minSdk}, targetSdk=${project.targetSdk}, versionName=${project.versionName}, versionCode=${project.versionCode}
Architect Backend Plan: ${JSON.stringify(archPlan)}
User Prompt: ${cleanPrompt}
${contextFilesBlock ? `Existing Context:\n${contextFilesBlock}` : ""}`,
      jsonMode: true,
      signal
    });

    const [uiRes, androidRes, backendRes] = await Promise.all([uiTask, androidTask, backendTask]);

    const uiParsed = extractGeneratedFilesFromAi(uiRes.text);
    const androidParsed = extractGeneratedFilesFromAi(androidRes.text);
    const backendParsed = extractGeneratedFilesFromAi(backendRes.text);

    for (const [res, parsed, label] of [
      [uiRes, uiParsed, "UI Developer"],
      [androidRes, androidParsed, "Android Developer"],
      [backendRes, backendParsed, "Backend Developer"]
    ]) {
      roleTrace.push({
        roleId: res.roleId,
        roleLabel: label,
        providerId: res.providerId,
        modelId: res.modelId,
        status: "COMPLETED",
        latencyMs: res.latencyMs,
        filesProduced: parsed.files.map((f) => f.path)
      });
    }

    const preliminaryContribs = [
      { role: "Backend Developer", files: backendParsed.files },
      { role: "UI Developer", files: uiParsed.files },
      { role: "Android Developer", files: androidParsed.files }
    ];

    // Pre-integrate so Security Reviewer & Code Reviewer audit actual candidate files
    const preIntegrated = this.integrationEngine.integrate({
      project,
      existingFiles: project.files,
      specialistContributions: preliminaryContribs,
      incremental: isIncremental
    });

    emitStage("REVIEWING", "Security Reviewer & Code Reviewer", "Auditing permissions, imports, and Kotlin consistency...");

    const auditContext = preIntegrated.files
      .filter((f) => f.path.endsWith(".kt") || f.path.endsWith(".xml") || f.path.endsWith(".gradle.kts"))
      .map((f) => `=== ${f.path} ===\n${f.content.slice(0, 3500)}`)
      .join("\n\n");

    const securityTask = this._invokeTeamRole({
      roleAssignment: assignments.security_reviewer,
      userId,
      systemPrompt:
        "You are the Android Security & Play Policy Reviewer. Audit the Android project for hardcoded keys, dangerous/prohibited Play permissions (REQUEST_INSTALL_PACKAGES, MANAGE_EXTERNAL_STORAGE, QUERY_ALL_PACKAGES), or unsafe Gradle code. Return JSON: `{ \"approved\": true/false, \"securityNotes\": [\"...\"], \"files\": [] }` (only include \"files\" entries if a file strictly needs a security patch).",
      prompt: `Static Pre-check Warnings: ${JSON.stringify(preIntegrated.warnings)}\nStatic Pre-check Errors: ${JSON.stringify(preIntegrated.errors)}\n\nProject Files:\n${auditContext}`,
      jsonMode: true,
      signal
    });

    const codeReviewTask = this._invokeTeamRole({
      roleAssignment: assignments.code_reviewer,
      userId,
      systemPrompt:
        "You are the Senior Android Code Reviewer. Check Kotlin files for missing imports, mismatched package names, unresolved references between UI screens and MainActivity, or broken Compose syntax. Return JSON: `{ \"approved\": true/false, \"reviewNotes\": [\"...\"], \"files\": [] }` (include fixed files only if a real defect was found).",
      prompt: `Package: ${pkg}\nUser Prompt: ${cleanPrompt}\nStatic Check Issues: ${JSON.stringify([...preIntegrated.errors, ...preIntegrated.warnings])}\n\nProject Files:\n${auditContext}`,
      jsonMode: true,
      signal
    });

    const [secRes, revRes] = await Promise.all([securityTask, codeReviewTask]);
    const secParsed = extractGeneratedFilesFromAi(secRes.text);
    const revParsed = extractGeneratedFilesFromAi(revRes.text);

    roleTrace.push({
      roleId: "security_reviewer",
      roleLabel: "Security Reviewer",
      providerId: secRes.providerId,
      modelId: secRes.modelId,
      status: "COMPLETED",
      latencyMs: secRes.latencyMs,
      notes: secParsed.securityNotes,
      filesPatched: secParsed.files.map((f) => f.path)
    });
    roleTrace.push({
      roleId: "code_reviewer",
      roleLabel: "Code Reviewer",
      providerId: revRes.providerId,
      modelId: revRes.modelId,
      status: "COMPLETED",
      latencyMs: revRes.latencyMs,
      notes: revParsed.reviewNotes,
      filesPatched: revParsed.files.map((f) => f.path)
    });

    emitStage("INTEGRATING", "Project Integration Engine", "Merging patches, deduplicating dependencies, and creating version snapshot...");

    const finalIntegrated = this.integrationEngine.integrate({
      project,
      existingFiles: preIntegrated.files,
      specialistContributions: [
        { role: "Security Reviewer", files: secParsed.files },
        { role: "Code Reviewer", files: revParsed.files }
      ],
      incremental: true
    });

    const teamSummaryText = String(archPlan.summary || cleanPrompt).slice(0, 260);
    const teamEntry = {
      sessionId: `team_${Date.now()}`,
      prompt: cleanPrompt.slice(0, 600),
      mode: isIncremental ? "INCREMENTAL_UPDATE" : "NEW_APP",
      roles: roleTrace,
      validationValid: finalIntegrated.valid,
      validationErrors: finalIntegrated.errors,
      validationWarnings: finalIntegrated.warnings,
      changelog: finalIntegrated.changelog,
      createdAtEpochMs: Date.now()
    };

    const { project: updatedProject, snapshot, backupSnapshot } =
      this.projectStore.applyIntegratedFilesWithBackup(userId, projectId, {
        files: finalIntegrated.files,
        summary: `${isIncremental ? "Incremental AI update" : "Generated app"}: ${teamSummaryText}`,
        createdBy: "Multi-AI Team",
        changelog: finalIntegrated.changelog,
        architecturePlan: archPlan,
        teamEntry
      });

    emitStage("COMPLETED", null, "Multi-AI Android project integration complete.");

    return {
      project: updatedProject,
      snapshot,
      backupSnapshot,
      integrationReport: {
        valid: finalIntegrated.valid,
        errors: finalIntegrated.errors,
        warnings: finalIntegrated.warnings,
        changelog: finalIntegrated.changelog
      },
      teamSession: teamEntry
    };
  }
}

export function sanitizeAiError(err) {
  return redactSecrets(err?.message || "Multi-AI generation failed.");
}
