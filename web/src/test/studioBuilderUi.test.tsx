import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../components/AppShell";
import { StudioBuilderPage } from "../pages/StudioBuilderPage";
import { backendClient } from "../services/backendClient";
import type {
  AuthenticatedUserView,
  NavPageId,
  StudioProject,
  StudioProjectSummary
} from "../types/myraa";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TEST_USER: AuthenticatedUserView = {
  uid: "studio_user_1",
  displayName: "Sakibul",
  email: "sakibul@example.com",
  phoneNumber: "",
  photoURL: "",
  emailVerified: true,
  providerIds: ["google.com"]
};

const SAMPLE_SUMMARY: StudioProjectSummary = {
  projectId: "studio_proj_1",
  userId: "studio_user_1",
  name: "PulseChat",
  packageName: "com.myraa.pulsechat",
  description: "Compose chat app",
  compileSdk: 36,
  minSdk: 24,
  targetSdk: 36,
  kotlinVersion: "2.2.10",
  agpVersion: "9.1.1",
  gradleVersion: "9.3.1",
  versionName: "1.0.0",
  versionCode: 1,
  fileCount: 2,
  snapshotCount: 1,
  latestBuildStatus: "SUCCEEDED",
  latestArtifact: null,
  createdAtEpochMs: 1700000000000,
  updatedAtEpochMs: 1700000000000
};

const SAMPLE_PROJECT: StudioProject = {
  projectId: "studio_proj_1",
  userId: "studio_user_1",
  name: "PulseChat",
  packageName: "com.myraa.pulsechat",
  description: "Compose chat app",
  compileSdk: 36,
  minSdk: 24,
  targetSdk: 36,
  kotlinVersion: "2.2.10",
  agpVersion: "9.1.1",
  gradleVersion: "9.3.1",
  versionName: "1.0.0",
  versionCode: 1,
  architecturePlan: null,
  files: [
    {
      path: "app/src/main/java/com/myraa/pulsechat/MainActivity.kt",
      content: 'package com.myraa.pulsechat\nclass MainActivity {}'
    },
    {
      path: "app/build.gradle.kts",
      content: 'plugins { id("com.android.application") }'
    }
  ],
  snapshots: [
    {
      snapshotId: "snap_1",
      versionNumber: 1,
      summary: "Initial Android Compose project workspace",
      createdBy: "MYRAA Project Workspace",
      changelog: ["ADD MainActivity.kt"],
      createdAtEpochMs: 1700000000000,
      files: []
    }
  ],
  buildHistory: [
    {
      jobId: "job_123",
      buildType: "DEBUG",
      status: "SUCCEEDED",
      appName: "PulseChat",
      packageName: "com.myraa.pulsechat",
      versionName: "1.0.0",
      versionCode: 1,
      durationMs: 14200,
      errorSummary: "",
      parsedErrors: [],
      artifact: {
        jobId: "job_123",
        fileName: "pulsechat-debug-1.0.0.apk",
        downloadPath: "/v1/artifacts/job_123/apk",
        sha256: "a".repeat(64),
        sizeBytes: 245760,
        buildType: "DEBUG",
        apkVerified: true,
        signatureVerified: true,
        expiresAtEpochMs: Date.now() + 86400000
      },
      repairAttempts: [],
      recordedAtEpochMs: 1700000000000
    }
  ],
  teamLog: [
    {
      sessionId: "team_1",
      prompt: "Create chat UI",
      mode: "NEW_APP",
      roles: [
        {
          roleId: "ai_architect",
          roleLabel: "AI Architect",
          providerId: "groq",
          modelId: "openai/gpt-oss-120b",
          status: "COMPLETED",
          latencyMs: 320
        }
      ],
      validationValid: true,
      validationErrors: [],
      validationWarnings: [],
      changelog: ["ADD app/src/main/java/com/myraa/pulsechat/MainActivity.kt"],
      createdAtEpochMs: 1700000000000
    }
  ],
  createdAtEpochMs: 1700000000000,
  updatedAtEpochMs: 1700000000000
};

describe("MYRAA AI Studio Web UI", () => {
  it("shows App Builder Studio navigation button in AppShell", () => {
    const onSelect = vi.fn();
    render(
      <AppShell
        activePage={"studio" as NavPageId}
        onSelectPage={onSelect}
        user={TEST_USER}
        backendHealthy={true}
        connectedProviderCount={2}
        onSignOut={vi.fn()}
      >
        <div>Studio Body</div>
      </AppShell>
    );

    const studioBtn = screen.getByRole("button", { name: "App Builder Studio" });
    expect(studioBtn).toBeInTheDocument();
    fireEvent.click(studioBtn);
    expect(onSelect).toHaveBeenCalledWith("studio");
  });

  it("renders StudioBuilderPage with Multi-AI roles, file editor, APK download card, and saves file edits", async () => {
    vi.spyOn(backendClient, "listStudioProjects").mockResolvedValue([SAMPLE_SUMMARY]);
    vi.spyOn(backendClient, "fetchBuildCapabilities").mockResolvedValue({
      apkBuildReady: true,
      androidSdkFound: true,
      sdkRoot: "/opt/android/sdk",
      gradleBin: "gradle",
      gradleAvailable: true,
      javaAvailable: true,
      apksignerFound: true,
      gradleOffline: false,
      maxConcurrentBuilds: 2,
      buildTimeoutMs: 240000,
      advisoryMessage: "Android SDK, JDK, and Gradle worker are ready."
    });
    vi.spyOn(backendClient, "getStudioProject").mockResolvedValue(SAMPLE_PROJECT);
    const saveSpy = vi.spyOn(backendClient, "upsertStudioFile").mockResolvedValue({
      ...SAMPLE_PROJECT,
      files: [
        {
          path: "app/src/main/java/com/myraa/pulsechat/MainActivity.kt",
          content: "// updated content"
        },
        SAMPLE_PROJECT.files[1]
      ]
    });

    render(<StudioBuilderPage backendUrl="https://myraa-super-brain-backend.onrender.com" />);

    await waitFor(() => {
      expect(screen.getByText(/GRADLE \+ ANDROID SDK READY/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/VERIFIED APK READY/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download pulsechat-debug-1.0.0.apk/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download Source ZIP/i })).toBeInTheDocument();
    expect(screen.getByText("groq • openai/gpt-oss-120b")).toBeInTheDocument();

    const editor = screen.getByLabelText("Project source code editor") as HTMLTextAreaElement;
    expect(editor.value).toContain("package com.myraa.pulsechat");

    fireEvent.change(editor, { target: { value: "// updated content" } });
    fireEvent.click(screen.getByRole("button", { name: /Save File/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        "https://myraa-super-brain-backend.onrender.com",
        "studio_proj_1",
        "app/src/main/java/com/myraa/pulsechat/MainActivity.kt",
        "// updated content"
      );
    });
  });
});
