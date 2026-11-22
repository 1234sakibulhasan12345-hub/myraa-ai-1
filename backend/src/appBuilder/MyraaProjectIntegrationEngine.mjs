import { BuildValidationError, inspectBuildFiles, sanitizeRelativePath } from "../buildSecurity.mjs";

const EMBEDDED_SECRET_PATTERNS = [
  { name: "Groq API key", regex: /\bgsk_[A-Za-z0-9]{16,}\b/ },
  { name: "OpenRouter API key", regex: /\bsk-or-v1-[A-Za-z0-9]{16,}\b/ },
  { name: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { name: "NVIDIA NIM API key", regex: /\bnvapi-[A-Za-z0-9_-]{16,}\b/ },
  { name: "Google API key literal", regex: /\bAIza[0-9A-Za-z\-_]{25,}\b/ },
  { name: "MYRAA Vault Secret", regex: /MYRAA_KEY_VAULT_SECRET/i },
  { name: "Private Key Block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ }
];

const DEFAULT_REQUIRED_COMPOSE_DEPS = [
  'implementation(platform("androidx.compose:compose-bom:2024.09.00"))',
  'implementation("androidx.core:core-ktx:1.18.0")',
  'implementation("androidx.activity:activity-compose:1.10.1")',
  'implementation("androidx.compose.material3:material3")',
  'implementation("androidx.compose.ui:ui")',
  'implementation("androidx.compose.ui:ui-tooling-preview")'
];

export class MyraaProjectIntegrationEngine {
  /**
   * Collects, deduplicates, checks conflicts/imports/Gradle compatibility/security,
   * and produces a clean integrated file array + static validation report + changelog.
   */
  integrate({
    project,
    existingFiles = [],
    specialistContributions = [],
    incremental = false
  }) {
    const warnings = [];
    const errors = [];
    const mergedMap = new Map();

    // 1. Seed with existing files if incremental or to keep non-overwritten project baseline
    for (const f of existingFiles || []) {
      if (!f || typeof f.path !== "string") continue;
      try {
        const clean = sanitizeRelativePath(f.path);
        mergedMap.set(clean, {
          path: clean,
          content: String(f.content ?? ""),
          updatedBy: String(f.updatedBy || "workspace")
        });
      } catch (err) {
        errors.push(`Existing file '${f.path}' invalid: ${err.message}`);
      }
    }

    // 2. Collect code from specialist AI models
    for (const contrib of specialistContributions || []) {
      if (!contrib || !Array.isArray(contrib.files)) continue;
      const role = String(contrib.role || "AI Specialist");
      for (const item of contrib.files) {
        if (!item || typeof item.path !== "string" || typeof item.content !== "string") continue;
        let cleanPath;
        try {
          cleanPath = sanitizeRelativePath(item.path);
        } catch (err) {
          warnings.push(`[${role}] Skipped invalid path '${item.path}': ${err.message}`);
          continue;
        }
        if (cleanPath === "local.properties" || cleanPath.endsWith(".jks") || cleanPath.endsWith(".keystore")) {
          warnings.push(`[${role}] Blocked forbidden keystore/local.properties file '${cleanPath}'.`);
          continue;
        }
        if (incremental === false && !item.content.trim()) {
          warnings.push(`[${role}] Ignored empty file '${cleanPath}'.`);
          continue;
        }
        mergedMap.set(cleanPath, {
          path: cleanPath,
          content: item.content,
          updatedBy: role
        });
      }
    }

    // 3. Ensure package/Kotlin file normalization & dependency deduplication
    const pkg = project.packageName;
    const pkgPath = pkg.replace(/\./g, "/");
    this._ensureBaselineFiles(mergedMap, project, warnings);
    this._normalizeAppGradle(mergedMap, project, warnings);
    this._normalizeManifest(mergedMap, project, warnings);

    // 4. Validate Kotlin files for secrets, package alignment, and duplicate top-level symbols
    const symbolOwners = new Map(); // "package:Kind:Name" -> path
    for (const [filePath, entry] of mergedMap.entries()) {
      for (const secretRule of EMBEDDED_SECRET_PATTERNS) {
        if (secretRule.regex.test(entry.content)) {
          errors.push(`Security Violation: ${secretRule.name} detected inside '${filePath}'. Remove credentials and use runtime user/backend configuration.`);
        }
      }

      if (filePath.endsWith(".kt")) {
        // Verify package declaration aligns with project or subpackage
        const pkgMatch = entry.content.match(/^\s*package\s+([a-zA-Z0-9_.]+)/m);
        if (!pkgMatch) {
          warnings.push(`Added missing package declaration '${pkg}' to '${filePath}'.`);
          mergedMap.set(filePath, {
            ...entry,
            content: `package ${pkg}\n\n${entry.content}`
          });
        } else {
          const declaredPkg = pkgMatch[1];
          const expectedSubdir = `app/src/main/java/${declaredPkg.replace(/\./g, "/")}/`;
          if (!declaredPkg.startsWith(pkg) && !filePath.startsWith("app/src/test/")) {
            warnings.push(`File '${filePath}' uses package '${declaredPkg}' while project package is '${pkg}'.`);
          }
          // Check duplicate top-level class / object / interface / enum / screen Composable declarations
          const ktDeclRe = /^(?:data\s+class|sealed\s+class|class|object|interface|enum\s+class)\s+([A-Z][A-Za-z0-9_]*)/gm;
          let m;
          while ((m = ktDeclRe.exec(entry.content)) !== null) {
            const symKey = `${declaredPkg}:type:${m[1]}`;
            const prevOwner = symbolOwners.get(symKey);
            if (prevOwner && prevOwner !== filePath) {
              errors.push(`Duplicate definition '${m[1]}' in package '${declaredPkg}': defined in both '${prevOwner}' and '${filePath}'.`);
            } else {
              symbolOwners.set(symKey, filePath);
            }
          }
          if (filePath.startsWith("app/src/main/java/com/example/") && pkg !== "com.example") {
            warnings.push(`Path '${filePath}' does not match namespace '${pkgPath}'.`);
          }
        }
      }
    }

    // 5. Run platform build security validation (Play permissions, Gradle RCE, sizes)
    const integratedList = Array.from(mergedMap.values()).sort((a, b) => a.path.localeCompare(b.path));
    try {
      inspectBuildFiles(integratedList);
    } catch (err) {
      if (err instanceof BuildValidationError) {
        errors.push(err.message);
      } else {
        errors.push(err?.message || "Static build validation failed.");
      }
    }

    // 6. Compute truthful changelog compared to previous files
    const prevByPath = new Map((existingFiles || []).map((f) => [f.path, f.content]));
    const changelog = [];
    for (const file of integratedList) {
      const prev = prevByPath.get(file.path);
      if (prev === undefined) {
        changelog.push(`ADD ${file.path}`);
      } else if (prev !== file.content) {
        changelog.push(`MODIFY ${file.path}`);
      }
    }
    for (const prevPath of prevByPath.keys()) {
      if (!mergedMap.has(prevPath)) {
        changelog.push(`DELETE ${prevPath}`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      changelog,
      files: integratedList
    };
  }

  _ensureBaselineFiles(fileMap, project, warnings) {
    const pkg = project.packageName;
    const pkgPath = pkg.replace(/\./g, "/");
    const appNameSafe = String(project.name || "MYRAA App").replace(/[<>&"]/g, "");

    if (!fileMap.has("gradle.properties")) {
      fileMap.set("gradle.properties", {
        path: "gradle.properties",
        content: `org.gradle.jvmargs=-Xmx1536m -Dfile.encoding=UTF-8\nandroid.useAndroidX=true\nkotlin.code.style=official\n`,
        updatedBy: "Integration Engine"
      });
    }

    if (!fileMap.has("settings.gradle.kts")) {
      fileMap.set("settings.gradle.kts", {
        path: "settings.gradle.kts",
        content: `pluginManagement {\n  repositories {\n    google()\n    mavenCentral()\n    gradlePluginPortal()\n  }\n}\ndependencyResolutionManagement {\n  repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)\n  repositories {\n    google()\n    mavenCentral()\n  }\n}\nrootProject.name = "${appNameSafe}"\ninclude(":app")\n`,
        updatedBy: "Integration Engine"
      });
      warnings.push("Generated standard settings.gradle.kts.");
    }

    if (!fileMap.has("build.gradle.kts")) {
      fileMap.set("build.gradle.kts", {
        path: "build.gradle.kts",
        content: `plugins {\n  id("com.android.application") version "${project.agpVersion || "9.1.1"}" apply false\n  id("org.jetbrains.kotlin.plugin.compose") version "${project.kotlinVersion || "2.2.10"}" apply false\n}\n`,
        updatedBy: "Integration Engine"
      });
      warnings.push("Generated root build.gradle.kts.");
    }

    if (!fileMap.has("app/proguard-rules.pro")) {
      fileMap.set("app/proguard-rules.pro", {
        path: "app/proguard-rules.pro",
        content: "# MYRAA AI Studio ProGuard Rules\n-keepattributes SourceFile,LineNumberTable\n",
        updatedBy: "Integration Engine"
      });
    }

    if (!fileMap.has("app/src/main/res/values/strings.xml")) {
      fileMap.set("app/src/main/res/values/strings.xml", {
        path: "app/src/main/res/values/strings.xml",
        content: `<resources>\n  <string name="app_name">${appNameSafe}</string>\n</resources>\n`,
        updatedBy: "Integration Engine"
      });
    }

    if (!fileMap.has("app/src/main/AndroidManifest.xml")) {
      fileMap.set("app/src/main/AndroidManifest.xml", {
        path: "app/src/main/AndroidManifest.xml",
        content: `<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n  <uses-permission android:name="android.permission.INTERNET" />\n  <application android:allowBackup="true" android:label="@string/app_name">\n    <activity android:name=".MainActivity" android:exported="true">\n      <intent-filter>\n        <action android:name="android.intent.action.MAIN" />\n        <category android:name="android.intent.category.LAUNCHER" />\n      </intent-filter>\n    </activity>\n  </application>\n</manifest>\n`,
        updatedBy: "Integration Engine"
      });
      warnings.push("Generated fallback AndroidManifest.xml.");
    }

    const hasMainActivity = Array.from(fileMap.keys()).some(
      (p) => p.endsWith("/MainActivity.kt") || p === `app/src/main/java/${pkgPath}/MainActivity.kt`
    );
    if (!hasMainActivity) {
      fileMap.set(`app/src/main/java/${pkgPath}/MainActivity.kt`, {
        path: `app/src/main/java/${pkgPath}/MainActivity.kt`,
        content: `package ${pkg}\n\nimport android.os.Bundle\nimport androidx.activity.ComponentActivity\nimport androidx.activity.compose.setContent\nimport androidx.compose.material3.MaterialTheme\nimport androidx.compose.material3.Surface\nimport androidx.compose.material3.Text\n\nclass MainActivity : ComponentActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n    setContent {\n      MaterialTheme {\n        Surface { Text("${appNameSafe}") }\n      }\n    }\n  }\n}\n`,
        updatedBy: "Integration Engine"
      });
      warnings.push("Synthesized missing MainActivity.kt entrypoint.");
    }
  }

  _normalizeAppGradle(fileMap, project, warnings) {
    const existing = fileMap.get("app/build.gradle.kts");
    if (!existing) {
      fileMap.set("app/build.gradle.kts", {
        path: "app/build.gradle.kts",
        content: `plugins {\n  id("com.android.application")\n  id("org.jetbrains.kotlin.plugin.compose")\n}\nandroid {\n  namespace = "${project.packageName}"\n  compileSdk = ${project.compileSdk || 36}\n  defaultConfig {\n    applicationId = "${project.packageName}"\n    minSdk = ${project.minSdk || 24}\n    targetSdk = ${project.targetSdk || 36}\n    versionCode = ${project.versionCode || 1}\n    versionName = "${project.versionName || "1.0.0"}"\n  }\n  compileOptions {\n    sourceCompatibility = JavaVersion.VERSION_11\n    targetCompatibility = JavaVersion.VERSION_11\n  }\n  buildFeatures {\n    compose = true\n  }\n}\ndependencies {\n  ${DEFAULT_REQUIRED_COMPOSE_DEPS.join("\n  ")}\n}\n`,
        updatedBy: "Integration Engine"
      });
      warnings.push("Generated default app/build.gradle.kts.");
      return;
    }

    // Deduplicate identical implementation(...) lines inside dependencies { ... }
    const lines = existing.content.split(/\r?\n/);
    const deduped = [];
    const seenDeps = new Set();
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^(?:implementation|api|ksp|testImplementation|androidTestImplementation)\s*\(/.test(trimmed)) {
        if (seenDeps.has(trimmed)) {
          warnings.push(`Removed duplicate Gradle dependency: ${trimmed}`);
          continue;
        }
        seenDeps.add(trimmed);
      }
      deduped.push(line);
    }

    let updated = deduped.join("\n");
    if (!updated.includes("org.jetbrains.kotlin.plugin.compose") && updated.includes("compose = true")) {
      updated = updated.replace(
        /plugins\s*\{/,
        'plugins {\n  id("org.jetbrains.kotlin.plugin.compose")'
      );
      warnings.push("Added missing Kotlin Compose compiler plugin to app/build.gradle.kts.");
    }

    if (updated !== existing.content) {
      fileMap.set("app/build.gradle.kts", {
        ...existing,
        content: updated
      });
    }
  }

  _normalizeManifest(fileMap, project, warnings) {
    const manifest = fileMap.get("app/src/main/AndroidManifest.xml");
    if (!manifest) return;
    let content = manifest.content;
    if (!content.includes("android.intent.action.MAIN")) {
      warnings.push("AndroidManifest.xml does not declare a MAIN/LAUNCHER activity.");
    }
    // Strip legacy package="..." attribute if AGP namespace handles it cleanly? Keep compatible: AGP 9 dislikes package attribute only on some setups, leave alone unless malformed.
    if (content !== manifest.content) {
      fileMap.set("app/src/main/AndroidManifest.xml", { ...manifest, content });
    }
  }
}
