import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BuildValidationError, sanitizeRelativePath, validateProjectMetadata } from "../buildSecurity.mjs";

const ALLOWED_UID_RE = /^[A-Za-z0-9_\-]{1,128}$/;
const ALLOWED_PROJECT_ID_RE = /^[A-Za-z0-9_\-]{3,80}$/;

function nowMs() {
  return Date.now();
}

function defaultScaffoldFiles({
  appName,
  packageName,
  compileSdk = 36,
  minSdk = 24,
  targetSdk = 36,
  versionName = "1.0.0",
  versionCode = 1,
  kotlinVersion = "2.2.10",
  agpVersion = "9.1.1"
}) {
  const pkgPath = packageName.replace(/\./g, "/");
  return [
    {
      path: "gradle.properties",
      content: `org.gradle.jvmargs=-Xmx1536m -Dfile.encoding=UTF-8\nandroid.useAndroidX=true\nkotlin.code.style=official\n`,
      updatedBy: "scaffold"
    },
    {
      path: "settings.gradle.kts",
      content: `pluginManagement {
  repositories {
    google()
    mavenCentral()
    gradlePluginPortal()
  }
}
dependencyResolutionManagement {
  repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
  repositories {
    google()
    mavenCentral()
  }
}
rootProject.name = "${appName.replace(/"/g, "")}"
include(":app")
`,
      updatedBy: "scaffold"
    },
    {
      path: "build.gradle.kts",
      content: `plugins {
  id("com.android.application") version "${agpVersion}" apply false
  id("org.jetbrains.kotlin.plugin.compose") version "${kotlinVersion}" apply false
}
`,
      updatedBy: "scaffold"
    },
    {
      path: "app/build.gradle.kts",
      content: `plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.plugin.compose")
}
android {
  namespace = "${packageName}"
  compileSdk = ${compileSdk}
  defaultConfig {
    applicationId = "${packageName}"
    minSdk = ${minSdk}
    targetSdk = ${targetSdk}
    versionCode = ${versionCode}
    versionName = "${versionName}"
  }
  buildTypes {
    release {
      isMinifyEnabled = false
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
  }
  buildFeatures {
    compose = true
  }
}
dependencies {
  implementation(platform("androidx.compose:compose-bom:2024.09.00"))
  implementation("androidx.core:core-ktx:1.18.0")
  implementation("androidx.activity:activity-compose:1.10.1")
  implementation("androidx.compose.material3:material3")
  implementation("androidx.compose.ui:ui")
  implementation("androidx.compose.ui:ui-tooling-preview")
}
`,
      updatedBy: "scaffold"
    },
    {
      path: "app/proguard-rules.pro",
      content: `# MYRAA AI Studio generated ProGuard rules\n-keepattributes SourceFile,LineNumberTable\n`,
      updatedBy: "scaffold"
    },
    {
      path: "app/src/main/AndroidManifest.xml",
      content: `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.INTERNET" />
  <application
    android:allowBackup="true"
    android:label="@string/app_name">
    <activity
      android:name=".MainActivity"
      android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity>
  </application>
</manifest>
`,
      updatedBy: "scaffold"
    },
    {
      path: "app/src/main/res/values/strings.xml",
      content: `<resources>\n  <string name="app_name">${appName.replace(/[<>&"]/g, "")}</string>\n</resources>\n`,
      updatedBy: "scaffold"
    },
    {
      path: `app/src/main/java/${pkgPath}/MainActivity.kt`,
      content: `package ${packageName}

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    StudioStarterScreen()
                }
            }
        }
    }
}

@Composable
fun StudioStarterScreen() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Text(text = "${appName.replace(/"/g, "")}", style = MaterialTheme.typography.headlineMedium)
        Text(text = "Created in MYRAA AI Studio", style = MaterialTheme.typography.bodyMedium)
    }
}
`,
      updatedBy: "scaffold"
    }
  ];
}

export class StudioStoreError extends Error {
  constructor(message, statusCode = 400, errorCode = "STUDIO_ERROR") {
    super(message);
    this.name = "StudioStoreError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export class MyraaAppProjectStore {
  constructor(options = {}) {
    const env = options.env || process.env;
    this.baseDir =
      options.studioDir || env.MYRAA_STUDIO_DIR || path.join(os.tmpdir(), "myraa-studio-projects");
  }

  _ensureUserDir(userId) {
    const cleanUid = String(userId || "").trim();
    if (!ALLOWED_UID_RE.test(cleanUid)) {
      throw new StudioStoreError("Invalid user identifier.", 400, "INVALID_USER");
    }
    const dir = path.join(this.baseDir, cleanUid);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return dir;
  }

  _projectPath(userId, projectId) {
    const cleanId = String(projectId || "").trim();
    if (!ALLOWED_PROJECT_ID_RE.test(cleanId)) {
      throw new StudioStoreError("Invalid project identifier.", 400, "INVALID_PROJECT_ID");
    }
    return path.join(this._ensureUserDir(userId), `${cleanId}.json`);
  }

  _findProjectFileOwner(projectId) {
    const cleanId = String(projectId || "").trim();
    if (!ALLOWED_PROJECT_ID_RE.test(cleanId)) return null;
    if (!fs.existsSync(this.baseDir)) return null;
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(this.baseDir, entry.name, `${cleanId}.json`);
      if (fs.existsSync(candidate)) {
        return { ownerId: entry.name, filePath: candidate };
      }
    }
    return null;
  }

  _readProjectRaw(userId, projectId) {
    const userPath = this._projectPath(userId, projectId);
    if (!fs.existsSync(userPath)) {
      const other = this._findProjectFileOwner(projectId);
      if (other && other.ownerId !== userId) {
        throw new StudioStoreError(
          "Forbidden: Android Studio project belongs to another user.",
          403,
          "FORBIDDEN_PROJECT"
        );
      }
      throw new StudioStoreError("Android Studio project not found.", 404, "PROJECT_NOT_FOUND");
    }
    return JSON.parse(fs.readFileSync(userPath, "utf8"));
  }

  _writeProjectRaw(project) {
    const targetPath = this._projectPath(project.userId, project.projectId);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(project, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  }

  listProjects(userId) {
    const dir = this._ensureUserDir(userId);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    const list = [];
    for (const file of files) {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        list.push(this._toSummary(p));
      } catch {
        // Skip corrupt entry
      }
    }
    return list.sort((a, b) => b.updatedAtEpochMs - a.updatedAtEpochMs);
  }

  createProject(
    userId,
    {
      name,
      packageName,
      description = "",
      compileSdk = 36,
      minSdk = 24,
      targetSdk = 36,
      kotlinVersion = "2.2.10",
      agpVersion = "9.1.1",
      gradleVersion = "9.3.1",
      versionName = "1.0.0",
      versionCode = 1,
      initialFiles = null
    }
  ) {
    const cleanName = String(name || "").trim() || "MYRAA Android App";
    const cleanPkg =
      String(packageName || "").trim() ||
      `com.myraa.${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 18) || "app"}`;

    try {
      validateProjectMetadata({
        appName: cleanName,
        packageName: cleanPkg,
        versionName,
        versionCode
      });
    } catch (err) {
      throw new StudioStoreError(err.message, 400, "INVALID_METADATA");
    }

    const projectId = `studio_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = nowMs();

    const files = Array.isArray(initialFiles) && initialFiles.length > 0
      ? initialFiles.map((f) => ({
          path: sanitizeRelativePath(f.path),
          content: String(f.content ?? ""),
          updatedBy: String(f.updatedBy || "user"),
          updatedAtEpochMs: now
        }))
      : defaultScaffoldFiles({
          appName: cleanName,
          packageName: cleanPkg,
          compileSdk: Number(compileSdk) || 36,
          minSdk: Number(minSdk) || 24,
          targetSdk: Number(targetSdk) || 36,
          versionName,
          versionCode: Number(versionCode) || 1,
          kotlinVersion,
          agpVersion
        }).map((f) => ({ ...f, updatedAtEpochMs: now }));

    const initialSnapshot = {
      snapshotId: `snap_1_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
      versionNumber: 1,
      summary: "Initial Android Compose project workspace",
      createdBy: "MYRAA Project Workspace",
      changelog: files.map((f) => `ADD ${f.path}`),
      createdAtEpochMs: now,
      files: files.map((f) => ({ path: f.path, content: f.content }))
    };

    const project = {
      projectId,
      userId,
      name: cleanName,
      packageName: cleanPkg,
      description: String(description || "").slice(0, 2000),
      compileSdk: Number(compileSdk) || 36,
      minSdk: Number(minSdk) || 24,
      targetSdk: Number(targetSdk) || 36,
      kotlinVersion: String(kotlinVersion || "2.2.10"),
      agpVersion: String(agpVersion || "9.1.1"),
      gradleVersion: String(gradleVersion || "9.3.1"),
      versionName: String(versionName || "1.0.0"),
      versionCode: Number(versionCode) || 1,
      architecturePlan: null,
      files,
      snapshots: [initialSnapshot],
      buildHistory: [],
      teamLog: [],
      createdAtEpochMs: now,
      updatedAtEpochMs: now
    };

    this._writeProjectRaw(project);
    return project;
  }

  getProject(userId, projectId) {
    return this._readProjectRaw(userId, projectId);
  }

  updateProjectMetadata(userId, projectId, patch = {}) {
    const project = this._readProjectRaw(userId, projectId);
    const nextName = patch.name !== undefined ? String(patch.name).trim() : project.name;
    const nextPkg = patch.packageName !== undefined ? String(patch.packageName).trim() : project.packageName;
    const nextVerName = patch.versionName !== undefined ? String(patch.versionName).trim() : project.versionName;
    const nextVerCode = patch.versionCode !== undefined ? Number(patch.versionCode) : project.versionCode;

    try {
      validateProjectMetadata({
        appName: nextName,
        packageName: nextPkg,
        versionName: nextVerName,
        versionCode: nextVerCode
      });
    } catch (err) {
      throw new StudioStoreError(err.message, 400, "INVALID_METADATA");
    }

    project.name = nextName;
    project.packageName = nextPkg;
    project.versionName = nextVerName;
    project.versionCode = nextVerCode;
    if (patch.description !== undefined) project.description = String(patch.description).slice(0, 2000);
    if (patch.compileSdk !== undefined) project.compileSdk = Math.max(24, Math.min(36, Number(patch.compileSdk) || 36));
    if (patch.minSdk !== undefined) project.minSdk = Math.max(21, Math.min(35, Number(patch.minSdk) || 24));
    if (patch.targetSdk !== undefined) project.targetSdk = Math.max(24, Math.min(36, Number(patch.targetSdk) || 36));
    if (patch.kotlinVersion !== undefined) project.kotlinVersion = String(patch.kotlinVersion).slice(0, 24);
    if (patch.agpVersion !== undefined) project.agpVersion = String(patch.agpVersion).slice(0, 24);
    if (patch.gradleVersion !== undefined) project.gradleVersion = String(patch.gradleVersion).slice(0, 24);
    if (patch.architecturePlan !== undefined) project.architecturePlan = patch.architecturePlan;
    project.updatedAtEpochMs = nowMs();
    this._writeProjectRaw(project);
    return project;
  }

  deleteProject(userId, projectId) {
    this._readProjectRaw(userId, projectId); // enforces ownership check
    const target = this._projectPath(userId, projectId);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return false;
  }

  upsertFile(userId, projectId, { filePath, content, updatedBy = "user" }) {
    let cleanPath;
    try {
      cleanPath = sanitizeRelativePath(filePath);
    } catch (err) {
      if (err instanceof BuildValidationError) {
        throw new StudioStoreError(err.message, 400, "INVALID_FILE_PATH");
      }
      throw err;
    }

    const project = this._readProjectRaw(userId, projectId);
    const now = nowMs();
    const idx = project.files.findIndex((f) => f.path === cleanPath);
    const fileEntry = {
      path: cleanPath,
      content: String(content ?? ""),
      updatedBy: String(updatedBy || "user").slice(0, 64),
      updatedAtEpochMs: now
    };
    if (idx === -1) {
      project.files.push(fileEntry);
    } else {
      project.files[idx] = fileEntry;
    }
    project.files.sort((a, b) => a.path.localeCompare(b.path));
    project.updatedAtEpochMs = now;
    this._writeProjectRaw(project);
    return project;
  }

  deleteFile(userId, projectId, filePath) {
    const cleanPath = sanitizeRelativePath(filePath);
    const project = this._readProjectRaw(userId, projectId);
    const idx = project.files.findIndex((f) => f.path === cleanPath);
    if (idx === -1) {
      throw new StudioStoreError(`File '${cleanPath}' not found in workspace.`, 404, "FILE_NOT_FOUND");
    }
    project.files.splice(idx, 1);
    project.updatedAtEpochMs = nowMs();
    this._writeProjectRaw(project);
    return project;
  }

  createSnapshot(userId, projectId, { summary, createdBy = "user", changelog = [] }) {
    const project = this._readProjectRaw(userId, projectId);
    const nextVersion =
      project.snapshots.reduce((max, s) => Math.max(max, Number(s.versionNumber || 0)), 0) + 1;
    const snap = {
      snapshotId: `snap_${nextVersion}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
      versionNumber: nextVersion,
      summary: String(summary || `Version ${nextVersion}`).slice(0, 300),
      createdBy: String(createdBy || "user").slice(0, 80),
      changelog: Array.isArray(changelog) ? changelog.slice(0, 80) : [],
      createdAtEpochMs: nowMs(),
      files: project.files.map((f) => ({ path: f.path, content: f.content }))
    };
    project.snapshots.unshift(snap);
    if (project.snapshots.length > 30) {
      project.snapshots = project.snapshots.slice(0, 30);
    }
    project.updatedAtEpochMs = snap.createdAtEpochMs;
    this._writeProjectRaw(project);
    return { project, snapshot: snap };
  }

  applyIntegratedFilesWithBackup(
    userId,
    projectId,
    {
      files,
      summary,
      createdBy = "Multi-AI Team",
      changelog = [],
      architecturePlan = undefined,
      teamEntry = null
    }
  ) {
    const project = this._readProjectRaw(userId, projectId);
    const now = nowMs();

    // Always snapshot existing working state before replacing or modifying files
    const backupVersion =
      project.snapshots.reduce((max, s) => Math.max(max, Number(s.versionNumber || 0)), 0) + 1;
    const backupSnap = {
      snapshotId: `snap_${backupVersion}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
      versionNumber: backupVersion,
      summary: `Pre-change backup before: ${String(summary || "AI update").slice(0, 120)}`,
      createdBy: "Auto-Backup",
      changelog: [],
      createdAtEpochMs: now,
      files: project.files.map((f) => ({ path: f.path, content: f.content }))
    };

    const nextFiles = files.map((f) => ({
      path: sanitizeRelativePath(f.path),
      content: String(f.content ?? ""),
      updatedBy: String(f.updatedBy || createdBy).slice(0, 64),
      updatedAtEpochMs: now
    }));
    nextFiles.sort((a, b) => a.path.localeCompare(b.path));
    project.files = nextFiles;

    if (architecturePlan !== undefined) {
      project.architecturePlan = architecturePlan;
    }
    if (teamEntry) {
      project.teamLog.unshift(teamEntry);
      if (project.teamLog.length > 25) project.teamLog = project.teamLog.slice(0, 25);
    }

    const postVersion = backupVersion + 1;
    const newSnap = {
      snapshotId: `snap_${postVersion}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
      versionNumber: postVersion,
      summary: String(summary || `Integrated build update v${postVersion}`).slice(0, 300),
      createdBy: String(createdBy).slice(0, 80),
      changelog: Array.isArray(changelog) ? changelog.slice(0, 80) : [],
      createdAtEpochMs: now + 1,
      files: nextFiles.map((f) => ({ path: f.path, content: f.content }))
    };

    project.snapshots.unshift(backupSnap);
    project.snapshots.unshift(newSnap);
    if (project.snapshots.length > 30) {
      project.snapshots = project.snapshots.slice(0, 30);
    }
    project.updatedAtEpochMs = now + 1;
    this._writeProjectRaw(project);
    return { project, snapshot: newSnap, backupSnapshot: backupSnap };
  }

  restoreSnapshot(userId, projectId, snapshotId) {
    const project = this._readProjectRaw(userId, projectId);
    const targetSnap = project.snapshots.find((s) => s.snapshotId === snapshotId);
    if (!targetSnap) {
      throw new StudioStoreError(`Snapshot '${snapshotId}' not found.`, 404, "SNAPSHOT_NOT_FOUND");
    }

    return this.applyIntegratedFilesWithBackup(userId, projectId, {
      files: targetSnap.files.map((f) => ({
        path: f.path,
        content: f.content,
        updatedBy: `restore:v${targetSnap.versionNumber}`
      })),
      summary: `Restored snapshot v${targetSnap.versionNumber}: ${targetSnap.summary}`,
      createdBy: "Snapshot Restore",
      changelog: [`RESTORE v${targetSnap.versionNumber}`]
    });
  }

  recordBuildResult(userId, projectId, jobSnapshot, repairAttempts = []) {
    const project = this._readProjectRaw(userId, projectId);
    const entry = {
      jobId: jobSnapshot.jobId,
      buildType: jobSnapshot.buildType,
      status: jobSnapshot.status,
      appName: jobSnapshot.appName || project.name,
      packageName: jobSnapshot.packageName || project.packageName,
      versionName: jobSnapshot.versionName || project.versionName,
      versionCode: jobSnapshot.versionCode || project.versionCode,
      durationMs: jobSnapshot.durationMs || 0,
      errorSummary: jobSnapshot.errorSummary || "",
      parsedErrors: Array.isArray(jobSnapshot.parsedErrors) ? jobSnapshot.parsedErrors : [],
      artifact: jobSnapshot.artifact || null,
      repairAttempts,
      recordedAtEpochMs: nowMs()
    };

    const existingIdx = project.buildHistory.findIndex((b) => b.jobId === entry.jobId);
    if (existingIdx === -1) {
      project.buildHistory.unshift(entry);
    } else {
      project.buildHistory[existingIdx] = entry;
    }
    if (project.buildHistory.length > 30) {
      project.buildHistory = project.buildHistory.slice(0, 30);
    }
    project.updatedAtEpochMs = nowMs();
    this._writeProjectRaw(project);
    return project;
  }

  _toSummary(project) {
    const latestBuild = project.buildHistory?.[0] || null;
    return {
      projectId: project.projectId,
      userId: project.userId,
      name: project.name,
      packageName: project.packageName,
      description: project.description || "",
      compileSdk: project.compileSdk,
      minSdk: project.minSdk,
      targetSdk: project.targetSdk,
      kotlinVersion: project.kotlinVersion,
      agpVersion: project.agpVersion,
      gradleVersion: project.gradleVersion,
      versionName: project.versionName,
      versionCode: project.versionCode,
      fileCount: Array.isArray(project.files) ? project.files.length : 0,
      snapshotCount: Array.isArray(project.snapshots) ? project.snapshots.length : 0,
      latestBuildStatus: latestBuild?.status || null,
      latestArtifact: latestBuild?.artifact || null,
      createdAtEpochMs: project.createdAtEpochMs,
      updatedAtEpochMs: project.updatedAtEpochMs
    };
  }
}
