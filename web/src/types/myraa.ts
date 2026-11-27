export type NavPageId =
  | "dashboard"
  | "chat"
  | "studio"
  | "voice"
  | "providers"
  | "models"
  | "history"
  | "profile"
  | "settings"
  | "diagnostics"
  | "about";

export type BrainLanguage = "AUTO" | "EN" | "BN" | "BN_EN" | "HI" | "HINGLISH";
export type FirestoreLanguage = "AUTO" | "EN" | "BN" | "BN_EN";
export type RoutingPolicy = "AUTO_BALANCED" | "QUALITY_DEFAULT" | "ULTRA_FAST";
export type BrainMode = "AUTO" | "SINGLE" | "MULTI";

export type BrainActivityStatus =
  | "Idle"
  | "Analyzing"
  | "Routing"
  | "Consulting AI"
  | "Reviewing"
  | "Synthesizing"
  | "Completed"
  | "Failed";

export type SuperBrainDiagnosticState =
  | "CONFIGURED"
  | "CONNECTED"
  | "WORKING"
  | "DEGRADED"
  | "FAILED"
  | "NOT CONFIGURED";

export type BackendErrorCategory =
  | "INVALID_API_KEY"
  | "FIREBASE_AUTH_REQUIRED"
  | "APP_CHECK_REQUIRED"
  | "CONFIGURATION_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "NETWORK_ERROR"
  | "RATE_LIMITED"
  | "QUOTA_EXPIRED"
  | "NONE"
  | "MISSING_API_KEY";

export interface SuperBrainActivity {
  requestId: string;
  status: BrainActivityStatus;
  modeUsed: BrainMode;
  taskClassification?: {
    taskType: string;
    taskLabel: string;
    complexity: "LOW" | "MEDIUM" | "HIGH" | string;
    requiresVision?: boolean;
    requiresSecurityReview?: boolean;
    summary: string;
  };
  routingDecision?: {
    policy: string;
    reason: string;
    candidateCount: number;
    multiAiEligible: boolean;
  } | null;
  selectedModel?: {
    providerId: string;
    providerName: string;
    modelId: string;
    role: string;
  } | null;
  specialists: Array<{
    providerId: string;
    providerName: string;
    modelId: string;
    role: string;
    task: string;
    status: "SUCCESS" | "FAILED" | string;
    latencyMs: number;
    fallbackUsed: boolean;
    errorMessage?: string;
  }>;
  crossReview: {
    completed: boolean;
    reviewerProviderId: string;
    reviewerModelId: string;
    disagreementDetected: boolean;
    reviewSummary: string;
  };
  fallbackStatus: {
    triggered: boolean;
    reason: string;
    attempts: Array<{
      fromProviderId: string;
      toProviderId: string;
      reason: string;
    }>;
  };
  collaborationSummary: {
    modelsConsulted: string[];
    specialistTasksPerformed: string[];
    reviewCompleted: boolean;
    disagreementDetected: boolean;
    totalLatencyMs: number;
    deduplicated: boolean;
  };
}

export interface SuperBrainPhaseEvent {
  status: BrainActivityStatus;
  activity: SuperBrainActivity;
}

export interface ModelRegistryEntry {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  displayName: string;
  freeEligible: boolean;
  freeQuotaNotes: string;
  capabilities: {
    chat: boolean;
    coding: boolean;
    reasoning: boolean;
    vision: boolean;
    longContext: boolean;
  };
  contextLimit: number;
  speedTier: string;
  qualityTier: string;
  connectionStatus: SuperBrainDiagnosticState | string;
  diagnosticState: SuperBrainDiagnosticState | string;
  rateLimitStatus: string;
  lastSuccessfulTestEpochMs: number | null;
  availability: string;
  latencyEmaMs: number | null;
  keySource: string;
}

export interface SuperBrainDiagnosticsReport {
  generatedAtEpochMs: number;
  liveProbed: boolean;
  subsystems: Array<{
    id: string;
    label: string;
    status: SuperBrainDiagnosticState;
    detail: string;
  }>;
  providers: Array<{
    providerId: string;
    displayName: string;
    freeEligible: boolean;
    diagnosticState: SuperBrainDiagnosticState;
    keySource: string;
    maskedKeyHint: string;
    circuitState: string;
    rateLimited: boolean;
    latencyEmaMs: number | null;
    lastSuccessfulTestEpochMs: number | null;
    lastErrorCode: string;
    lastErrorMessage: string;
  }>;
  summary: {
    configuredProvidersCount: number;
    workingProvidersCount: number;
    availableFreeProvidersCount: number;
    multiAiReady: boolean;
    fallbackReady: boolean;
  };
}

export interface ProviderStatusItem {
  providerId: string;
  displayName: string;
  freeTier: boolean;
  connected: boolean;
  statusCode: string;
  errorCategory: BackendErrorCategory | string;
  keyConfigured: boolean;
  keySource: "USER_VAULT" | "SERVER_ENV" | "NONE" | "VAULT_ERROR" | string;
  maskedKeyHint: string;
  requiresAccountId: boolean;
  hasAccountId: boolean;
  latencyMs?: number;
  lastCheckedEpochMs?: number;
  message: string;
  models: string[];
}

export interface ProviderKeySummaryItem {
  providerId: string;
  displayName: string;
  keyConfigured: boolean;
  keySource: string;
  maskedKeyHint: string;
  requiresAccountId: boolean;
  hasAccountId: boolean;
  statusCode: string;
  errorCategory: string;
}

export interface VaultDiagnosticsInfo {
  masterKeySource: string;
  persistentMasterKey: boolean;
  vaultDirConfigured: boolean;
}

export interface BackendHealthInfo {
  status: string;
  service: string;
  appCheckAutoRegistrarConfigured: boolean;
  corsAllowlistCount?: number;
  timestampEpochMs: number;
  latencyMs: number;
}

export interface AppCheckRegistrarStatus {
  configured: boolean;
  credentialMode: string;
  projectId: string;
  androidPackage: string;
  reason: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  providerId: string;
  modelId: string;
  language: BrainLanguage;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  fallbackUsed?: boolean;
  fallbackFromProviderId?: string | null;
  superBrainActivity?: SuperBrainActivity;
  createdAtMs: number;
  error?: {
    category: BackendErrorCategory;
    message: string;
  };
}

export interface ConversationProject {
  id: string;
  userId: string;
  name: string;
  targetFramework: "ANDROID_COMPOSE" | "WEB_APP" | "BACKEND_API" | "FULLSTACK_SYSTEM";
  requirementsSummary: string;
  detectedLanguage: FirestoreLanguage;
  architectureSummary: string;
  status: "PLANNING" | "ACTIVE" | "PAUSED" | "ARCHIVED";
  updatedAtMs: number;
  syncedToFirestore: boolean;
}

export interface UserWorkspaceProfile {
  userId: string;
  displayName: string;
  preferredLanguage: FirestoreLanguage;
  routingPolicy: RoutingPolicy;
  activeProjectId?: string | null;
  backendServiceUrl?: string | null;
  preferredBuildType?: "DEBUG" | "RELEASE";
  defaultPackagePrefix?: string;
}

export interface AuthenticatedUserView {
  uid: string;
  displayName: string;
  email: string;
  phoneNumber: string;
  photoURL: string;
  emailVerified: boolean;
  providerIds: string[];
}

export interface AndroidOnlyCapability {
  id: string;
  title: string;
  description: string;
  notice: string;
}

export const ANDROID_ONLY_CAPABILITIES: AndroidOnlyCapability[] = [
  {
    id: "bg_mic",
    title: "Background Microphone & Wake Word Service",
    description: "Always-on foreground/background audio capture when the screen is off.",
    notice: "This feature requires the MYRAA Android application."
  },
  {
    id: "hands_free",
    title: "Hands-Free System Overlay Assistant",
    description: "Global floating overlay across third-party apps on Android.",
    notice: "This feature requires the MYRAA Android application."
  },
  {
    id: "accessibility",
    title: "Accessibility & Screen Awareness",
    description: "Reading UI hierarchy and automating on-screen actions safely.",
    notice: "This feature requires the MYRAA Android application."
  },
  {
    id: "sos",
    title: "Emergency SOS Automation",
    description: "Hardware button triggers, emergency SMS/location dispatch.",
    notice: "This feature requires the MYRAA Android application."
  },
  {
    id: "device_controls",
    title: "Phone, Google TV & PC Remote Controls",
    description: "Native intents, ADB/Cast/LAN device bridge and system settings toggles.",
    notice: "This feature requires the MYRAA Android application."
  }
];

export interface StudioProjectFile {
  path: string;
  content: string;
  updatedBy?: string;
  updatedAtEpochMs?: number;
}

export interface StudioProjectSnapshot {
  snapshotId: string;
  versionNumber: number;
  summary: string;
  createdBy: string;
  changelog: string[];
  createdAtEpochMs: number;
  files: Array<{ path: string; content: string }>;
}

export interface StudioParsedBuildError {
  file: string;
  line: number;
  column: number;
  severity: "ERROR" | "WARNING" | string;
  tool: string;
  message: string;
  excerpt: string;
}

export interface StudioBuildArtifact {
  jobId: string;
  fileName: string;
  downloadPath: string;
  sha256: string;
  sizeBytes: number;
  buildType: "DEBUG" | "RELEASE" | string;
  apkVerified: boolean;
  signatureVerified?: boolean;
  expiresAtEpochMs: number;
}

export interface StudioBuildJob {
  jobId: string;
  userId: string;
  projectId: string;
  buildType: "DEBUG" | "RELEASE" | string;
  appName: string;
  packageName: string;
  versionName: string;
  versionCode: number;
  status:
    | "QUEUED"
    | "PREPARING_WORKSPACE"
    | "RUNNING_GRADLE"
    | "VALIDATING_APK"
    | "SUCCEEDED"
    | "FAILED"
    | string;
  logs: string;
  errorSummary: string;
  parsedErrors?: StudioParsedBuildError[];
  createdAtEpochMs: number;
  durationMs: number;
  artifact: StudioBuildArtifact | null;
}

export interface StudioRepairAttempt {
  attempt: number;
  providerId?: string;
  modelId?: string;
  status?: string;
  summary?: string;
  error?: string;
  patchedFiles?: string[];
  snapshotId?: string;
  rebuildJobId?: string;
  rebuildStatus?: string;
}

export interface StudioTeamRoleTrace {
  roleId: string;
  roleLabel: string;
  providerId: string;
  modelId: string;
  status: string;
  latencyMs: number;
  summary?: string;
  filesProduced?: string[];
  filesPatched?: string[];
  notes?: string[];
}

export interface StudioTeamStreamProgress {
  stage: string;
  mode: string;
  activeRole: string | null;
  message: string;
  roles: StudioTeamRoleTrace[];
}

export interface StudioTeamSession {
  sessionId: string;
  prompt: string;
  mode: string;
  roles: StudioTeamRoleTrace[];
  validationValid: boolean;
  validationErrors: string[];
  validationWarnings: string[];
  changelog: string[];
  createdAtEpochMs: number;
}

export interface StudioBuildHistoryEntry {
  jobId: string;
  buildType: string;
  status: string;
  appName: string;
  packageName: string;
  versionName: string;
  versionCode: number;
  durationMs: number;
  errorSummary: string;
  parsedErrors: StudioParsedBuildError[];
  artifact: StudioBuildArtifact | null;
  repairAttempts: StudioRepairAttempt[];
  recordedAtEpochMs: number;
}

export interface StudioProjectSummary {
  projectId: string;
  userId: string;
  name: string;
  packageName: string;
  description: string;
  compileSdk: number;
  minSdk: number;
  targetSdk: number;
  kotlinVersion: string;
  agpVersion: string;
  gradleVersion: string;
  versionName: string;
  versionCode: number;
  fileCount: number;
  snapshotCount: number;
  latestBuildStatus: string | null;
  latestArtifact: StudioBuildArtifact | null;
  createdAtEpochMs: number;
  updatedAtEpochMs: number;
}

export interface StudioProject {
  projectId: string;
  userId: string;
  name: string;
  packageName: string;
  description: string;
  compileSdk: number;
  minSdk: number;
  targetSdk: number;
  kotlinVersion: string;
  agpVersion: string;
  gradleVersion: string;
  versionName: string;
  versionCode: number;
  architecturePlan: Record<string, unknown> | null;
  files: StudioProjectFile[];
  snapshots: StudioProjectSnapshot[];
  buildHistory: StudioBuildHistoryEntry[];
  teamLog: StudioTeamSession[];
  createdAtEpochMs: number;
  updatedAtEpochMs: number;
}

export interface BuildWorkerCapabilities {
  apkBuildReady: boolean;
  workerMode?: "LOCAL_TOOLCHAIN" | "REMOTE_DOCKER_WORKER" | string;
  executionTarget?: string;
  workerUrlConfigured?: boolean;
  workerReachable?: boolean;
  androidSdkFound: boolean;
  sdkRoot: string;
  androidHome?: string;
  androidSdkRoot?: string;
  platformsFound?: boolean;
  installedPlatforms?: string[];
  buildToolsFound?: boolean;
  installedBuildTools?: string[];
  gradleBin: string;
  gradleAvailable: boolean;
  javaAvailable: boolean;
  apksignerBin?: string;
  apksignerFound: boolean;
  gradleOffline: boolean;
  maxConcurrentBuilds: number;
  buildTimeoutMs: number;
  missingTools?: string[];
  workerError?: string;
  advisoryMessage: string;
}

