import { randomUUID } from "node:crypto";
import type { CleanerConfig } from "../config.js";
import { scanDependencies } from "./dep-scanner.js";
import { scanJunk } from "./junk-scanner.js";
import { scanModels } from "./model-scanner.js";
import { scanProjects } from "./project-scanner.js";
import { createDefaultCleanerDeps, getVolumeStats } from "./size-utils.js";
import type {
  CleanerDeps,
  CleanerScope,
  InternalCleanerItemBase,
  InternalDependencyItem,
  InternalIdleProjectItem,
  InternalJunkItem,
  InternalLocalModelItem,
  InternalScanSnapshot,
  PublicScanSnapshot,
  SnapshotMetrics,
} from "./types.js";

export const SNAPSHOT_SCOPE_TTL_MS = 15 * 60 * 1000;
export const PLAN_TTL_MS = 5 * 60 * 1000;
export const ALL_SCOPES: CleanerScope[] = [
  "dependencies",
  "junk",
  "projects",
  "models",
];

function stripInternal<T extends InternalCleanerItemBase>(
  item: T
): Omit<T, "authorizedTargets"> & { authorizedTargetCount: number } {
  const { authorizedTargets, ...rest } = item;
  return {
    ...rest,
    authorizedTargetCount: authorizedTargets.length,
  };
}

export function toPublicScanSnapshot(snapshot: InternalScanSnapshot): PublicScanSnapshot {
  return {
    meta: {
      scanId: snapshot.meta.scanId,
      configRevision: snapshot.meta.configRevision,
      scannedAtByScope: { ...snapshot.meta.scannedAtByScope },
      expiresAtByScope: { ...snapshot.meta.expiresAtByScope },
    },
    disk: { ...snapshot.disk },
    metrics: {
      ...snapshot.metrics,
      counts: { ...snapshot.metrics.counts },
    },
    dependencies: snapshot.dependencies.map(stripInternal),
    junk: snapshot.junk.map(stripInternal),
    projects: snapshot.projects.map(stripInternal),
    models: snapshot.models.map(stripInternal),
    warnings: [...snapshot.warnings],
    telemetry: {
      ...snapshot.telemetry,
      durationByScopeMs: { ...snapshot.telemetry.durationByScopeMs },
      permissionDeniedByScope: { ...snapshot.telemetry.permissionDeniedByScope },
    },
  };
}

function computeMetrics(
  dependencies: InternalDependencyItem[],
  junk: InternalJunkItem[],
  projects: InternalIdleProjectItem[],
  models: InternalLocalModelItem[]
): SnapshotMetrics {
  const dependenciesScannedBytes = dependencies.reduce((s, x) => s + x.scannedBytes, 0);
  const junkScannedBytes = junk
    .filter((x) => x.categoryId !== "trash")
    .reduce((s, x) => s + x.scannedBytes, 0);
  const projectsSourceScannedBytes = projects.reduce((s, x) => s + x.sourceScannedBytes, 0);
  const modelsRawScannedBytes = models.reduce((s, x) => s + x.scannedBytes, 0);
  const modelsDedupScannedBytes = models
    .filter((x) => x.dedupPrimary)
    .reduce((s, x) => s + x.scannedBytes, 0);

  // Conservative estimate: exclude protected, ignored, non-executable, active/unknown models
  const estDep = dependencies
    .filter((x) => !x.isProtected && !x.isIgnored && x.allowedActions.length > 0 && x.risk !== "danger")
    .reduce((s, x) => s + x.scannedBytes, 0);
  const estJunk = junk
    .filter(
      (x) =>
        !x.isProtected &&
        !x.isIgnored &&
        x.categoryId !== "trash" &&
        !x.isManualOnly &&
        x.allowedActions.length > 0 &&
        x.usageState !== "active" &&
        x.usageState !== "unknown"
    )
    .reduce((s, x) => s + x.scannedBytes, 0);
  const estModels = models
    .filter(
      (x) =>
        x.dedupPrimary &&
        !x.isProtected &&
        !x.isIgnored &&
        x.allowedActions.length > 0 &&
        x.usageState === "idle"
    )
    .reduce((s, x) => s + x.scannedBytes, 0);

  return {
    dependenciesScannedBytes,
    junkScannedBytes,
    projectsSourceScannedBytes,
    modelsRawScannedBytes,
    modelsDedupScannedBytes,
    estimatedReclaimableBytes: estDep + estJunk + estModels,
    counts: {
      dependencies: dependencies.length,
      junk: junk.length,
      projects: projects.length,
      models: models.length,
    },
  };
}

/**
 * Computes plan expiry clamped to BOTH PLAN_TTL_MS and the earliest expiry
 * of every referenced scope in the snapshot (Astra Round-2 P1-4).
 * Returns null if any target scope is missing or already expired.
 */
export function computePlanExpiry(
  createdAtMs: number,
  targetScopes: CleanerScope[],
  snapshot: InternalScanSnapshot
): number | null {
  let minExpiry = createdAtMs + PLAN_TTL_MS;
  for (const scope of new Set(targetScopes)) {
    const expIso = snapshot.meta.expiresAtByScope[scope];
    if (!expIso) return null;
    const expMs = Date.parse(expIso);
    if (!Number.isFinite(expMs) || expMs <= createdAtMs) return null;
    if (expMs < minExpiry) minExpiry = expMs;
  }
  return minExpiry;
}

export class CleanerSnapshotStore {
  private latest: InternalScanSnapshot | null = null;
  private hasRunBefore = false;
  private readonly deps: CleanerDeps;

  constructor(deps?: Partial<CleanerDeps>) {
    this.deps = createDefaultCleanerDeps(deps);
  }

  getInternalSnapshot(): InternalScanSnapshot | null {
    return this.latest;
  }

  getPublicSnapshot(): PublicScanSnapshot | null {
    return this.latest ? toPublicScanSnapshot(this.latest) : null;
  }

  isScopeValid(scope: CleanerScope, configRevision: string, nowMs = this.deps.nowMs()): boolean {
    if (!this.latest) return false;
    if (this.latest.meta.configRevision !== configRevision) return false;
    const expIso = this.latest.meta.expiresAtByScope[scope];
    if (!expIso) return false;
    const expMs = Date.parse(expIso);
    return Number.isFinite(expMs) && expMs > nowMs;
  }

  invalidateIfConfigChanged(configRevision: string): boolean {
    if (this.latest && this.latest.meta.configRevision !== configRevision) {
      this.latest = null;
      return true;
    }
    return false;
  }

  invalidateScopes(scopes: CleanerScope[]): void {
    if (!this.latest) return;
    const next = { ...this.latest, meta: { ...this.latest.meta } };
    next.meta.scanId = `scan_${randomUUID().slice(0, 12)}`;
    next.meta.scannedAtByScope = { ...this.latest.meta.scannedAtByScope };
    next.meta.expiresAtByScope = { ...this.latest.meta.expiresAtByScope };

    for (const s of scopes) {
      delete next.meta.scannedAtByScope[s];
      delete next.meta.expiresAtByScope[s];
      if (s === "dependencies") next.dependencies = [];
      if (s === "junk") next.junk = [];
      if (s === "projects") next.projects = [];
      if (s === "models") next.models = [];
    }
    next.metrics = computeMetrics(next.dependencies, next.junk, next.projects, next.models);
    this.latest = next;
  }

  /**
   * Executes a read-only scan.
   * - Generates a NEW scanId on every committed update.
   * - Preserves original scannedAt/expiresAt for un-rescanned scopes (NEVER extends TTL).
   * - If canceled via AbortSignal, throws an AbortError and NEVER publishes a partial snapshot.
   */
  async runScan(
    config: CleanerConfig,
    requestedScopes: CleanerScope[] = ALL_SCOPES,
    signal?: AbortSignal
  ): Promise<InternalScanSnapshot> {
    if (signal?.aborted) {
      throw new DOMException("Scan aborted before start", "AbortError");
    }

    this.invalidateIfConfigChanged(config.configRevision);
    const scopeSet = new Set<CleanerScope>(requestedScopes);
    const isFirstRun = !this.hasRunBefore;
    this.deps.resetPeakConcurrency();

    const startMs = this.deps.nowMs();
    const durationByScopeMs: Partial<Record<CleanerScope, number>> = {};
    const permissionDeniedByScope: Partial<Record<CleanerScope, number>> = {};
    const warnings: string[] = [];
    let scannedCount = 0;
    let skippedCount = 0;
    let timedOutCount = 0;
    let errorCount = 0;

    const prev = this.latest;
    const prevValid = prev && prev.meta.configRevision === config.configRevision ? prev : null;

    let dependencies = prevValid ? prevValid.dependencies : [];
    let junk = prevValid ? prevValid.junk : [];
    let projects = prevValid ? prevValid.projects : [];
    let models = prevValid ? prevValid.models : [];

    const scannedAtByScope: Partial<Record<CleanerScope, string>> = prevValid
      ? { ...prevValid.meta.scannedAtByScope }
      : {};
    const expiresAtByScope: Partial<Record<CleanerScope, string>> = prevValid
      ? { ...prevValid.meta.expiresAtByScope }
      : {};

    const diskPromise = getVolumeStats(this.deps.homeDir, this.deps, signal);

    if (scopeSet.has("dependencies")) {
      const t0 = this.deps.nowMs();
      const res = await scanDependencies(config, this.deps, signal);
      if (signal?.aborted) throw new DOMException("Scan aborted", "AbortError");
      durationByScopeMs.dependencies = this.deps.nowMs() - t0;
      dependencies = res.items;
      scannedCount += res.stats.scannedCount;
      skippedCount += res.stats.skippedCount;
      timedOutCount += res.stats.timedOutCount;
      errorCount += res.stats.errorCount;
      permissionDeniedByScope.dependencies = res.stats.permissionDeniedCount;
      warnings.push(...res.stats.warnings);
      const now = this.deps.nowMs();
      scannedAtByScope.dependencies = new Date(now).toISOString();
      expiresAtByScope.dependencies = new Date(now + SNAPSHOT_SCOPE_TTL_MS).toISOString();
    }

    const parallelTasks: Array<Promise<void>> = [];

    if (scopeSet.has("junk")) {
      parallelTasks.push(
        (async () => {
          const t0 = this.deps.nowMs();
          const res = await scanJunk(config, this.deps, signal);
          if (signal?.aborted) return;
          durationByScopeMs.junk = this.deps.nowMs() - t0;
          junk = res.items;
          scannedCount += res.stats.scannedCount;
          skippedCount += res.stats.skippedCount;
          timedOutCount += res.stats.timedOutCount;
          errorCount += res.stats.errorCount;
          permissionDeniedByScope.junk = res.stats.permissionDeniedCount;
          warnings.push(...res.stats.warnings);
          const now = this.deps.nowMs();
          scannedAtByScope.junk = new Date(now).toISOString();
          expiresAtByScope.junk = new Date(now + SNAPSHOT_SCOPE_TTL_MS).toISOString();
        })()
      );
    }

    if (scopeSet.has("projects")) {
      parallelTasks.push(
        (async () => {
          const t0 = this.deps.nowMs();
          const res = await scanProjects(config, this.deps, dependencies, signal);
          if (signal?.aborted) return;
          durationByScopeMs.projects = this.deps.nowMs() - t0;
          projects = res.items;
          scannedCount += res.stats.scannedCount;
          skippedCount += res.stats.skippedCount;
          timedOutCount += res.stats.timedOutCount;
          errorCount += res.stats.errorCount;
          permissionDeniedByScope.projects = res.stats.permissionDeniedCount;
          warnings.push(...res.stats.warnings);
          const now = this.deps.nowMs();
          scannedAtByScope.projects = new Date(now).toISOString();
          expiresAtByScope.projects = new Date(now + SNAPSHOT_SCOPE_TTL_MS).toISOString();
        })()
      );
    }

    if (scopeSet.has("models")) {
      parallelTasks.push(
        (async () => {
          const t0 = this.deps.nowMs();
          const res = await scanModels(config, this.deps, signal);
          if (signal?.aborted) return;
          durationByScopeMs.models = this.deps.nowMs() - t0;
          models = res.items;
          scannedCount += res.stats.scannedCount;
          skippedCount += res.stats.skippedCount;
          timedOutCount += res.stats.timedOutCount;
          errorCount += res.stats.errorCount;
          permissionDeniedByScope.models = res.stats.permissionDeniedCount;
          warnings.push(...res.stats.warnings);
          const now = this.deps.nowMs();
          scannedAtByScope.models = new Date(now).toISOString();
          expiresAtByScope.models = new Date(now + SNAPSHOT_SCOPE_TTL_MS).toISOString();
        })()
      );
    }

    await Promise.all(parallelTasks);
    const disk = await diskPromise;

    if (signal?.aborted) {
      throw new DOMException("Scan aborted", "AbortError");
    }

    const totalDurationMs = this.deps.nowMs() - startMs;
    const snapshot: InternalScanSnapshot = {
      meta: {
        scanId: `scan_${randomUUID().slice(0, 12)}`,
        configRevision: config.configRevision,
        scannedAtByScope,
        expiresAtByScope,
      },
      disk,
      metrics: computeMetrics(dependencies, junk, projects, models),
      dependencies,
      junk,
      projects,
      models,
      warnings,
      telemetry: {
        durationMs: totalDurationMs,
        durationByScopeMs,
        scannedCount,
        skippedCount,
        timedOutCount,
        errorCount,
        permissionDeniedByScope,
        peakSubprocessConcurrency: this.deps.getPeakConcurrency(),
        isFirstRun,
      },
    };

    this.hasRunBefore = true;
    this.latest = snapshot;
    return snapshot;
  }
}
