import type { CleanerConfig } from "../config.js";

export type CleanerScope = "dependencies" | "junk" | "projects" | "models";
export type RiskLevel = "safe" | "low" | "caution" | "danger" | "protected";
export type UsageState = "idle" | "active" | "unknown";
export type UsageEvidence =
  | "provider_confirmed"
  | "process_observed"
  | "reference_only"
  | "unverified";
export type AuditState = "not_checked" | "passed" | "blocked" | "incomplete";
export type DeleteAction = "purge" | "trash" | "ollama-rm" | "unlink" | "empty-trash";
export type EcosystemId =
  | "node"
  | "python"
  | "rust"
  | "swift"
  | "java"
  | "go"
  | "flutter"
  | "cpp"
  | "generic";
export type ModelProvider =
  | "ollama"
  | "omlx"
  | "lmstudio"
  | "huggingface"
  | "modelscope"
  | "custom";

export interface FileIdentity {
  dev: string;
  ino: string;
  kind: "directory" | "file" | "symlink";
  mtimeMs: number;
  ctimeMs: number;
  mtimeNs: string;
  ctimeNs: string;
  linkTarget?: string;
}

export interface AncestorRef {
  path: string;
  dev: string;
  ino: string;
}

export interface DescendantManifestEntry {
  path: string;
  realPath: string;
  identity: FileIdentity;
}

export interface AuthorizedTarget {
  targetId: string;
  path: string;
  realPath: string;
  allowedRootPath: string;
  allowedRootIdentity: FileIdentity;
  identity: FileIdentity;
  ancestorChain: AncestorRef[];
  scannedBytes: number;
  hasFullDescendantManifest: boolean;
  descendantManifest?: DescendantManifestEntry[];
}

export interface DiskVolumeStats {
  mountPoint: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
}

export interface ScanMetadata {
  scanId: string;
  configRevision: string;
  scannedAtByScope: Partial<Record<CleanerScope, string>>;
  expiresAtByScope: Partial<Record<CleanerScope, string>>;
}

export interface ScanTelemetry {
  durationMs: number;
  durationByScopeMs: Partial<Record<CleanerScope, number>>;
  scannedCount: number;
  skippedCount: number;
  timedOutCount: number;
  errorCount: number;
  permissionDeniedByScope: Partial<Record<CleanerScope, number>>;
  peakSubprocessConcurrency: number;
  isFirstRun: boolean;
}

export interface InternalCleanerItemBase {
  id: string;
  scope: CleanerScope;
  name: string;
  path: string;
  realPath: string;
  allowedRootPath: string;
  scannedBytes: number;
  fileCount?: number;
  lastModifiedAt: string;
  ageDays: number;
  risk: RiskLevel;
  riskReason: string;
  defaultAction: DeleteAction | null;
  allowedActions: DeleteAction[];
  isProtected: boolean;
  protectedReason?: string;
  isIgnored: boolean;
  reconstructHint?: string;
  authorizedTargets: AuthorizedTarget[];
  hasFullDescendantManifest: boolean;
}

export type PublicCleanerItemBase = Omit<
  InternalCleanerItemBase,
  "authorizedTargets"
> & {
  authorizedTargetCount: number;
};

export interface InternalDependencyItem extends InternalCleanerItemBase {
  scope: "dependencies";
  projectName: string;
  projectRoot: string;
  ecosystem: EcosystemId;
  artifactKind: string;
  markerFile: string;
  hasGitTrackedFiles: boolean | null;
  hasNestedGitRepo: boolean | null;
  deepAuditState: AuditState;
  deepAuditReason?: string;
}

export type PublicDependencyItem = Omit<
  InternalDependencyItem,
  "authorizedTargets"
> & {
  authorizedTargetCount: number;
};

export interface InternalJunkItem extends InternalCleanerItemBase {
  scope: "junk";
  categoryId: string;
  categoryLabel: string;
  cleanMode: "children" | "entry" | "empty-trash";
  isManualOnly: boolean;
  usageState?: UsageState;
  usageEvidence?: UsageEvidence;
  childCount: number;
  permissionDenied: boolean;
}

export type PublicJunkItem = Omit<InternalJunkItem, "authorizedTargets"> & {
  authorizedTargetCount: number;
};

export interface ProjectGitStatus {
  gitAuditState: "ok" | "not_repo" | "unknown";
  topLevelPath: string | null;
  hasRemote: boolean;
  branch: string | null;
  dirtyCount: number;
  unpushedCurrentBranch: number;
  unpushedAllBranches: number;
  stashCount: number;
  hasWorktrees: boolean;
  hasSubmodules: boolean;
  ignoredSensitiveFiles: string[];
  lastCommitAt: string | null;
  auditError?: string;
}

export interface InternalIdleProjectItem extends InternalCleanerItemBase {
  scope: "projects";
  gitStatus: ProjectGitStatus;
  activityTruncated: boolean;
  dependencyScannedBytes: number;
  sourceScannedBytes: number;
  dependencyItemIds: string[];
}

export type PublicIdleProjectItem = Omit<
  InternalIdleProjectItem,
  "authorizedTargets"
> & {
  authorizedTargetCount: number;
};

export interface ModelReference {
  provider: ModelProvider;
  linkPath: string;
  linkItemId: string;
  usageState: UsageState;
  usageEvidence: UsageEvidence;
}

export interface InternalLocalModelItem extends InternalCleanerItemBase {
  scope: "models";
  provider: ModelProvider;
  modelKey: string;
  modelDigest?: string;
  isSymlink: boolean;
  linkTargetRaw?: string;
  brokenLink?: boolean;
  canonicalOwnerInScope: boolean;
  referencedBy: ModelReference[];
  usageState: UsageState;
  usageEvidence: UsageEvidence;
  usageReason: string;
  isPartialBlob?: boolean;
  dedupPrimary: boolean;
  readOnlyReason?: string;
}

export type PublicLocalModelItem = Omit<
  InternalLocalModelItem,
  "authorizedTargets"
> & {
  authorizedTargetCount: number;
};

export interface SnapshotMetrics {
  dependenciesScannedBytes: number;
  junkScannedBytes: number;
  projectsSourceScannedBytes: number;
  modelsRawScannedBytes: number;
  modelsDedupScannedBytes: number;
  estimatedReclaimableBytes: number;
  counts: Record<CleanerScope, number>;
}

export interface InternalScanSnapshot {
  meta: ScanMetadata;
  disk: DiskVolumeStats;
  metrics: SnapshotMetrics;
  dependencies: InternalDependencyItem[];
  junk: InternalJunkItem[];
  projects: InternalIdleProjectItem[];
  models: InternalLocalModelItem[];
  warnings: string[];
  telemetry: ScanTelemetry;
}

export interface PublicScanSnapshot {
  meta: ScanMetadata;
  disk: DiskVolumeStats;
  metrics: SnapshotMetrics;
  dependencies: PublicDependencyItem[];
  junk: PublicJunkItem[];
  projects: PublicIdleProjectItem[];
  models: PublicLocalModelItem[];
  warnings: string[];
  telemetry: ScanTelemetry;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface ExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  cwd?: string;
}

export type CleanerExecFn = (
  cmd: string,
  args: string[],
  opts?: ExecOptions
) => Promise<ExecResult>;

export interface TrashFnResult {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface CleanerDeps {
  platform: NodeJS.Platform;
  homeDir: string;
  cwd: string;
  nowMs: () => number;
  exec: CleanerExecFn;
  concurrencyLimit: number;
  getPeakConcurrency: () => number;
  resetPeakConcurrency: () => void;
  config?: CleanerConfig;
  hardDenyPaths?: string[];
  trashFn?: (targetPath: string, signal?: AbortSignal) => Promise<TrashFnResult>;
  revealFn?: (targetPath: string) => Promise<void>;
}

export interface CleanRequestItem {
  id: string;
  action?: DeleteAction;
  onlyDependencies?: boolean;
  cleanupBrokenLinks?: boolean;
}

export interface CleanPreviewRequest {
  scanId: string;
  items: CleanRequestItem[];
}

export interface CleanPlanTarget {
  itemId: string;
  scope: CleanerScope;
  name: string;
  path: string;
  realPath: string;
  action: DeleteAction;
  risk: RiskLevel;
  estimatedBytes: number;
  authorizedTargets: AuthorizedTarget[];
  modelProvider?: ModelProvider;
  modelKey?: string;
  modelDigest?: string;
  isSymlink?: boolean;
  referencedBy?: ModelReference[];
  warnings: string[];
}

export interface CleanPlanConflict {
  itemId: string;
  name?: string;
  reason:
    | "duplicate"
    | "covered_by_parent"
    | "protected"
    | "active_or_unknown"
    | "risk_blocked"
    | "audit_blocked"
    | "audit_incomplete"
    | "not_found"
    | "invalid_action"
    | "missing_manifest";
  detail: string;
}

export interface CleanPlan {
  planId: string;
  scanId: string;
  configRevision: string;
  createdAt: string;
  expiresAt: string;
  resolvedTargets: CleanPlanTarget[];
  skippedConflicts: CleanPlanConflict[];
  totals: {
    targetCount: number;
    highRiskCount: number;
    purgeEstimatedBytes: number;
    trashEstimatedBytes: number;
  };
  warnings: string[];
}

export type CleanJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "canceled"
  | "interrupted";

export interface CleanJobItemResult {
  itemId: string;
  scope: CleanerScope;
  name: string;
  path: string;
  action: DeleteAction;
  estimatedBytes: number;
  status: "succeeded" | "failed" | "skipped" | "canceled";
  errorCode?: string;
  errorMessage?: string;
}

export interface CleanJob {
  jobId: string;
  kind: "scan" | "clean" | "empty-trash";
  runId?: string;
  scopes?: CleanerScope[];
  status: CleanJobStatus;
  startedAt: string;
  finishedAt?: string;
  progress: { done: number; total: number; currentLabel?: string };
  results?: CleanJobItemResult[];
  diskBeforeAvailable?: number;
  diskAfterAvailable?: number;
  observedVolumeDeltaBytes?: number | null;
  scanId?: string;
  error?: string;
}

export interface ScopeScanStats {
  scannedCount: number;
  skippedCount: number;
  timedOutCount: number;
  errorCount: number;
  permissionDeniedCount: number;
  warnings: string[];
}

export interface ScopeScanResult<T> {
  items: T[];
  stats: ScopeScanStats;
}
