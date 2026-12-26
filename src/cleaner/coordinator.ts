import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  getDefaultCleanerConfig,
  normalizeCleanerConfig,
  type CleanerConfig,
} from "../config.js";
import type { CleanupHistorySummary, Store } from "../db.js";
import type { CacheCategoryInfo, CacheCleanResult } from "../system-optimizer.js";
import { collectLegacyCaches, getLegacyCacheSpecs, purgeLegacyCategory, type LegacyCategorySnapshot } from "./legacy-cache.js";
import { auditDependencyTarget } from "./dep-scanner.js";
import {
  executePlanTarget,
  revealPathInFinder,
} from "./executor.js";
import {
  checkBidirectionalProtection,
  createDefaultCleanerDeps,
  getDefaultHardDenyPaths,
  getVolumeStats,
  isSameOrChild,
  resolveProtectedPaths,
} from "./size-utils.js";
import {
  ALL_SCOPES,
  CleanerSnapshotStore,
  computePlanExpiry,
  SNAPSHOT_SCOPE_TTL_MS,
} from "./snapshot-store.js";
import type {
  CleanerDeps,
  CleanerScope,
  CleanJob,
  CleanJobItemResult,
  CleanPlan,
  CleanPlanConflict,
  CleanPlanTarget,
  CleanPreviewRequest,
  DeleteAction,
  InternalCleanerItemBase,
  InternalDependencyItem,
  InternalIdleProjectItem,
  InternalJunkItem,
  InternalLocalModelItem,
  InternalScanSnapshot,
  PublicScanSnapshot,
} from "./types.js";

export const MAX_TARGETS_PER_PLAN = 50;
export const MAX_HIGH_RISK_PER_PLAN = 10;
const MAX_JOBS_RETAINED = 30;

export class CleanerBadRequestError extends Error {
  readonly status = 400;
}

export class CleanerConflictError extends Error {
  readonly status = 409;
}

export class CleanerNotFoundError extends Error {
  readonly status = 404;
}

function lookupInternalItem(
  snapshot: InternalScanSnapshot,
  id: string
):
  | InternalDependencyItem
  | InternalJunkItem
  | InternalIdleProjectItem
  | InternalLocalModelItem
  | null {
  return (
    snapshot.dependencies.find((x) => x.id === id) ??
    snapshot.junk.find((x) => x.id === id) ??
    snapshot.projects.find((x) => x.id === id) ??
    snapshot.models.find((x) => x.id === id) ??
    null
  );
}

function crossScopeInvalidations(scopes: Set<CleanerScope>): CleanerScope[] {
  const out = new Set<CleanerScope>();
  for (const s of scopes) {
    out.add(s);
    if (s === "dependencies") out.add("projects");
    if (s === "projects") out.add("dependencies");
    if (s === "models") out.add("junk");
  }
  return Array.from(out);
}

export class CleanerCoordinator {
  private readonly snapshotStore: CleanerSnapshotStore;
  private readonly deps: CleanerDeps;
  private readonly explicitHomeDir: boolean;
  private readonly plans = new Map<string, CleanPlan>();
  private scanningLegacy = false;
  private readonly jobs = new Map<string, CleanJob>();
  private readonly jobControllers = new Map<string, AbortController>();
  private legacySnapshots = new Map<string, LegacyCategorySnapshot>();
  private activeMutatingJobId: string | null = null;
  private activeScanJobId: string | null = null;
  private trashSnapshotInvalidated = false;

  constructor(
    private readonly getConfig: () => CleanerConfig,
    private readonly saveCleanerConfig: (next: CleanerConfig) => CleanerConfig,
    private readonly store: Store,
    deps?: Partial<CleanerDeps>
  ) {
    this.explicitHomeDir = Boolean(deps?.homeDir);
    this.deps = createDefaultCleanerDeps(deps);
    this.snapshotStore = new CleanerSnapshotStore(this.deps);
    this.store.recoverInterruptedCleanupRuns();
  }

  private getEffectiveHomeDir(): string {
    return this.explicitHomeDir ? this.deps.homeDir : path.resolve(os.homedir());
  }

  getSnapshotStore(): CleanerSnapshotStore {
    return this.snapshotStore;
  }

  getCurrentConfig(): CleanerConfig {
    return this.getConfig() ?? getDefaultCleanerConfig(this.deps.homeDir, this.deps.cwd);
  }

  private trimJobs(): void {
    if (this.jobs.size <= MAX_JOBS_RETAINED) return;
    const keys = Array.from(this.jobs.keys());
    for (let i = 0; i < keys.length - MAX_JOBS_RETAINED; i++) {
      const k = keys[i];
      if (k === this.activeMutatingJobId || k === this.activeScanJobId) continue;
      this.jobs.delete(k);
      this.jobControllers.delete(k);
    }
  }

  async getOverview(): Promise<{
    snapshot: PublicScanSnapshot | null;
    disk: Awaited<ReturnType<typeof getVolumeStats>>;
    config: CleanerConfig;
    activeJob: CleanJob | null;
    historySummary: {
      totalRuns: number;
      totalPurgedEstimatedBytes: number;
      totalTrashedEstimatedBytes: number;
    };
    trashSnapshotInvalidated: boolean;
  }> {
    const cfg = this.getCurrentConfig();
    this.snapshotStore.invalidateIfConfigChanged(cfg.configRevision);
    const disk = await getVolumeStats(this.deps.homeDir, this.deps);
    const snapshot = this.snapshotStore.getPublicSnapshot();
    const hist = this.store.getCleanupHistory(1);
    const activeId = this.activeMutatingJobId ?? this.activeScanJobId;
    return {
      snapshot,
      disk,
      config: cfg,
      activeJob: activeId ? this.jobs.get(activeId) ?? null : null,
      historySummary: {
        totalRuns: hist.totalRuns,
        totalPurgedEstimatedBytes: hist.totalPurgedEstimatedBytes,
        totalTrashedEstimatedBytes: hist.totalTrashedEstimatedBytes,
      },
      trashSnapshotInvalidated: this.trashSnapshotInvalidated,
    };
  }

  startScanJob(scopes?: CleanerScope[]): { jobId: string; scopes: CleanerScope[] } {
    if (this.activeMutatingJobId) {
      throw new CleanerConflictError("当前正在执行清理任务，请等待完成后再扫描");
    }
    if (this.activeScanJobId || this.scanningLegacy) {
      throw new CleanerConflictError("已有扫描任务正在运行中");
    }
    const validScopes: CleanerScope[] =
      Array.isArray(scopes) && scopes.length > 0
        ? Array.from(new Set(scopes.filter((s) => ALL_SCOPES.includes(s))))
        : [...ALL_SCOPES];
    if (validScopes.length === 0) {
      throw new CleanerBadRequestError("未指定有效的扫描分域");
    }

    const jobId = `job_scan_${randomUUID().slice(0, 12)}`;
    const ctrl = new AbortController();
    const job: CleanJob = {
      jobId,
      kind: "scan",
      scopes: validScopes,
      status: "running",
      startedAt: new Date(this.deps.nowMs()).toISOString(),
      progress: { done: 0, total: validScopes.length, currentLabel: "正在扫描…" },
    };
    this.jobs.set(jobId, job);
    this.jobControllers.set(jobId, ctrl);
    this.activeScanJobId = jobId;
    this.trimJobs();

    const cfg = this.getCurrentConfig();
    void (async () => {
      try {
        const snap = await this.snapshotStore.runScan(cfg, validScopes, ctrl.signal);
        this.plans.clear();
        if (validScopes.includes("junk")) {
          this.trashSnapshotInvalidated = false;
        }
        job.status = "completed";
        job.scanId = snap.meta.scanId;
        job.progress = { done: validScopes.length, total: validScopes.length, currentLabel: "扫描完成" };
      } catch (err) {
        if (ctrl.signal.aborted || (err as Error)?.name === "AbortError") {
          job.status = "canceled";
          job.error = "扫描已取消（未发布快照）";
        } else {
          job.status = "failed";
          job.error = (err as Error).message;
        }
      } finally {
        job.finishedAt = new Date(this.deps.nowMs()).toISOString();
        if (this.activeScanJobId === jobId) this.activeScanJobId = null;
      }
    })();

    return { jobId, scopes: validScopes };
  }

  getJob(jobId: string): CleanJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new CleanerNotFoundError("任务不存在");
    return job;
  }

  cancelJob(jobId: string): { ok: true; status: CleanJob["status"] } {
    const job = this.jobs.get(jobId);
    if (!job) throw new CleanerNotFoundError("任务不存在");
    if (job.status !== "running" && job.status !== "queued") {
      throw new CleanerConflictError("任务已结束，无法取消");
    }
    const ctrl = this.jobControllers.get(jobId);
    ctrl?.abort();
    return { ok: true, status: job.status };
  }

  private getValidSnapshotOrThrow(scanId: string): InternalScanSnapshot {
    const cfg = this.getCurrentConfig();
    this.snapshotStore.invalidateIfConfigChanged(cfg.configRevision);
    const snap = this.snapshotStore.getInternalSnapshot();
    if (!snap || snap.meta.scanId !== scanId) {
      throw new CleanerConflictError("扫描快照已过期或被刷新，请重新扫描");
    }
    return snap;
  }

  async createPreview(req: CleanPreviewRequest): Promise<CleanPlan> {
    if (!req || typeof req.scanId !== "string" || !Array.isArray(req.items) || req.items.length === 0) {
      throw new CleanerBadRequestError("请提供有效的 scanId 和至少一个待清理项目");
    }
    const snap = this.getValidSnapshotOrThrow(req.scanId);
    const cfg = this.getCurrentConfig();

    const resolvedTargets: CleanPlanTarget[] = [];
    const skippedConflicts: CleanPlanConflict[] = [];
    const warnings: string[] = [];
    const seenIds = new Set<string>();
    const protectedPaths = await resolveProtectedPaths([...cfg.excludePaths, ...cfg.ignoredItemPaths]);

    // First pass: expand project `onlyDependencies` and validate individual rules
    const rawCandidates: Array<{
      item: InternalCleanerItemBase;
      action: DeleteAction;
      warnings: string[];
    }> = [];

    let hasTrashAction = false;
    let hasEmptyTrashAction = false;

    for (const spec of req.items) {
      if (!spec || typeof spec.id !== "string") continue;
      if (seenIds.has(spec.id)) {
        skippedConflicts.push({
          itemId: spec.id,
          reason: "duplicate",
          detail: "重复选择的条目已自动去重",
        });
        continue;
      }
      seenIds.add(spec.id);

      const item = lookupInternalItem(snap, spec.id);
      if (!item) {
        skippedConflicts.push({
          itemId: spec.id,
          reason: "not_found",
          detail: "快照中未找到该条目",
        });
        continue;
      }

      if (item.isIgnored || checkBidirectionalProtection(item.realPath, protectedPaths, []).blocked) {
        skippedConflicts.push({ itemId: item.id, name: item.name, reason: "protected", detail: "已忽略或包含受保护路径" });
        continue;
      }

      // Handle project `onlyDependencies: true` by expanding each dep item individually (Astra P0-1)
      if (item.scope === "projects" && spec.onlyDependencies) {
        const proj = item as InternalIdleProjectItem;
        if (proj.dependencyItemIds.length === 0) {
          skippedConflicts.push({
            itemId: proj.id,
            name: proj.name,
            reason: "not_found",
            detail: "该项目没有可清理的关联依赖",
          });
          continue;
        }
        for (const depId of proj.dependencyItemIds) {
          if (seenIds.has(depId)) continue;
          seenIds.add(depId);
          const dep = snap.dependencies.find((d) => d.id === depId);
          if (!dep) continue;
          if (dep.isIgnored || dep.isProtected || dep.risk === "protected" || checkBidirectionalProtection(dep.realPath, protectedPaths, []).blocked) {
            skippedConflicts.push({
              itemId: dep.id,
              name: dep.name,
              reason: "protected",
              detail: dep.riskReason,
            });
            continue;
          }
          if (dep.risk === "danger" || dep.allowedActions.length === 0) {
            skippedConflicts.push({
              itemId: dep.id,
              name: dep.name,
              reason: "risk_blocked",
              detail: `「仅清依赖」跳过高风险/不可执行项：${dep.riskReason}`,
            });
            continue;
          }
          const depAction: DeleteAction = dep.defaultAction ?? dep.allowedActions[0];
          if (depAction === "trash") hasTrashAction = true;
          rawCandidates.push({
            item: dep,
            action: depAction,
            warnings: dep.reconstructHint ? [`恢复命令: ${dep.reconstructHint}`] : [],
          });
        }
        continue;
      }

      if (item.isProtected || item.risk === "protected") {
        skippedConflicts.push({
          itemId: item.id,
          name: item.name,
          reason: "protected",
          detail: item.riskReason,
        });
        continue;
      }

      if (item.scope === "models") {
        const m = item as InternalLocalModelItem;
        if (m.usageState !== "idle" && !(m.isSymlink && m.brokenLink)) {
          skippedConflicts.push({
            itemId: m.id,
            name: m.name,
            reason: "active_or_unknown",
            detail: `模型运行态为 ${m.usageState}：${m.usageReason}`,
          });
          continue;
        }
      }

      if (item.allowedActions.length === 0) {
        skippedConflicts.push({
          itemId: item.id,
          name: item.name,
          reason: "risk_blocked",
          detail: item.riskReason,
        });
        continue;
      }

      const requestedAction = spec.action ?? item.defaultAction ?? item.allowedActions[0];
      if (!item.allowedActions.includes(requestedAction)) {
        skippedConflicts.push({
          itemId: item.id,
          name: item.name,
          reason: "invalid_action",
          detail: `不允许对该条目执行 ${requestedAction}`,
        });
        continue;
      }

      if (requestedAction === "empty-trash") {
        hasEmptyTrashAction = true;
      } else if (requestedAction === "trash") {
        hasTrashAction = true;
      }

      // Directory purge requires complete descendant manifest (Astra Round-2 P0-2)
      if (requestedAction === "purge") {
        const missingManifest = item.authorizedTargets.some(
          (t) => t.identity.kind === "directory" && !t.hasFullDescendantManifest
        );
        if (missingManifest) {
          skippedConflicts.push({
            itemId: item.id,
            name: item.name,
            reason: "missing_manifest",
            detail: "目录缺少完整后代授权清单，禁止永久删除（请改用移入废纸篓）",
          });
          continue;
        }
      }

      const itemWarnings: string[] = [];
      if (item.scope === "dependencies" && item.reconstructHint) {
        itemWarnings.push(`恢复命令: ${item.reconstructHint}`);
      }
      if (item.scope === "models") {
        const m = item as InternalLocalModelItem;
        if (m.referencedBy.length > 0 && !m.isSymlink) {
          itemWarnings.push(
            `此实体被 ${m.referencedBy.length} 个引用方软链引用；cleanupBrokenLinks 默认关闭`
          );
        }
      }
      if (item.scope === "projects") {
        const p = item as InternalIdleProjectItem;
        if (p.risk === "danger") {
          itemWarnings.push(`高风险项目：${p.riskReason}`);
        }
      }

      rawCandidates.push({ item, action: requestedAction, warnings: itemWarnings });
    }

    // Strict Astra P0-3 rule: empty-trash MUST NEVER be batched with trash or other actions
    if (hasEmptyTrashAction) {
      throw new CleanerBadRequestError(
        "清空废纸篓必须通过独立的清空废纸篓流程操作，禁止与其他清理项合批"
      );
    }

    // Suppress parent-child overlaps (e.g. selecting both project-a and project-a/node_modules)
    rawCandidates.sort((a, b) => a.item.realPath.length - b.item.realPath.length);
    const acceptedPaths: string[] = [];

    for (const cand of rawCandidates) {
      const coveredBy = acceptedPaths.find((p) => isSameOrChild(p, cand.item.realPath));
      if (coveredBy) {
        skippedConflicts.push({
          itemId: cand.item.id,
          name: cand.item.name,
          reason: "covered_by_parent",
          detail: `已被父级路径覆盖: ${coveredBy}`,
        });
        continue;
      }

      // Stage-2 deep nested-repo audit for selected dependency items (Astra Round-2 P1-1)
      if (cand.item.scope === "dependencies") {
        const dep = cand.item as InternalDependencyItem;
        const audit = await auditDependencyTarget(dep, protectedPaths);
        if (audit.state === "blocked") {
          skippedConflicts.push({
            itemId: dep.id,
            name: dep.name,
            reason: "audit_blocked",
            detail: `深层安全审计拦截: ${audit.reason}`,
          });
          continue;
        }
        if (audit.state === "incomplete") {
          skippedConflicts.push({
            itemId: dep.id,
            name: dep.name,
            reason: "audit_incomplete",
            detail: `深层安全审计未完成: ${audit.reason}`,
          });
          continue;
        }
      }

      acceptedPaths.push(cand.item.realPath);
      const isModel = cand.item.scope === "models";
      const m = isModel ? (cand.item as InternalLocalModelItem) : null;
      resolvedTargets.push({
        itemId: cand.item.id,
        scope: cand.item.scope,
        name: cand.item.name,
        path: cand.item.path,
        realPath: cand.item.realPath,
        action: cand.action,
        risk: cand.item.risk,
        estimatedBytes: cand.item.scannedBytes,
        authorizedTargets: cand.item.authorizedTargets,
        ...(m
          ? {
              modelProvider: m.provider,
              modelKey: m.modelKey,
              modelDigest: m.modelDigest,
              isSymlink: m.isSymlink,
              referencedBy: m.referencedBy,
            }
          : {}),
        warnings: cand.warnings,
      });
    }

    if (resolvedTargets.length === 0) {
      throw new CleanerBadRequestError(
        skippedConflicts.length > 0
          ? `所选条目均被安全规则拦截或跳过（${skippedConflicts[0].detail}）`
          : "没有可执行的清理项"
      );
    }

    if (resolvedTargets.some(target => target.action === "ollama-rm") && resolvedTargets.length > 1) {
      throw new CleanerBadRequestError("请单独选择并确认要永久删除的 Ollama 模型");
    }

    // Batch caps (Astra Round-2 P1-4: count expanded actual targets!)
    const expandedCount = resolvedTargets.reduce(
      (sum, t) => sum + Math.max(1, t.authorizedTargets.length),
      0
    );
    if (expandedCount > MAX_TARGETS_PER_PLAN) {
      throw new CleanerBadRequestError(
        `单批展开后实际目标数 (${expandedCount}) 超过上限 (${MAX_TARGETS_PER_PLAN})，请分批清理`
      );
    }
    const highRiskCount = resolvedTargets.filter(
      (t) => (t.scope === "projects" || t.scope === "models") && !t.isSymlink
    ).length;
    if (highRiskCount > MAX_HIGH_RISK_PER_PLAN) {
      throw new CleanerBadRequestError(
        `单批高风险整项目/模型实体数 (${highRiskCount}) 超过上限 (${MAX_HIGH_RISK_PER_PLAN})，请分批处理`
      );
    }

    const nowMs = this.deps.nowMs();
    const targetScopes = Array.from(new Set(resolvedTargets.map((t) => t.scope)));
    const expiryMs = computePlanExpiry(nowMs, targetScopes, snap);
    if (!expiryMs) {
      throw new CleanerConflictError("相关分域扫描快照已过期，请重新扫描");
    }

    if (hasTrashAction) {
      warnings.push("移入废纸篓的文件可恢复，不会计入「已释放空间」统计。");
    }

    const purgeEstimatedBytes = resolvedTargets
      .filter((t) => t.action === "purge" || t.action === "ollama-rm")
      .reduce((s, t) => s + t.estimatedBytes, 0);
    const trashEstimatedBytes = resolvedTargets
      .filter((t) => t.action === "trash")
      .reduce((s, t) => s + t.estimatedBytes, 0);

    const plan: CleanPlan = {
      planId: `plan_${randomUUID().slice(0, 12)}`,
      scanId: snap.meta.scanId,
      configRevision: snap.meta.configRevision,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiryMs).toISOString(),
      resolvedTargets,
      skippedConflicts,
      totals: {
        targetCount: expandedCount,
        highRiskCount,
        purgeEstimatedBytes,
        trashEstimatedBytes,
      },
      warnings,
    };

    // A scan can finish while the nested repository audit awaits disk I/O.
    this.getValidSnapshotOrThrow(plan.scanId);
    for (const [id, previous] of this.plans) {
      if (previous.scanId !== plan.scanId || Date.parse(previous.expiresAt) <= nowMs) this.plans.delete(id);
    }
    this.plans.set(plan.planId, plan);
    return plan;
  }

  startCleanJob(planId: string, confirm: boolean): { jobId: string; runId: string } {
    if (confirm !== true) {
      throw new CleanerBadRequestError("必须显式传入 confirm: true 才能执行清理");
    }
    if (this.activeMutatingJobId) {
      throw new CleanerConflictError("已有清理任务正在执行中");
    }
    if (this.activeScanJobId || this.scanningLegacy) {
      throw new CleanerConflictError("当前正在扫描，请等待扫描完成后再执行清理");
    }
    const plan = this.plans.get(planId);
    if (!plan) {
      throw new CleanerConflictError("清理计划不存在或已失效，请重新扫描并预览");
    }

    const cfg = this.getCurrentConfig();
    if (plan.configRevision !== cfg.configRevision) {
      this.plans.delete(planId);
      throw new CleanerConflictError("清理配置已变更，旧计划已失效");
    }
    this.getValidSnapshotOrThrow(plan.scanId);
    if (this.deps.nowMs() >= Date.parse(plan.expiresAt)) {
      this.plans.delete(planId);
      throw new CleanerConflictError("清理计划或快照已过期，请重新扫描");
    }

    // Retire the snapshot before any asynchronous work, even on partial failure.
    const affected = new Set(plan.resolvedTargets.map(t => t.scope));
    if (plan.resolvedTargets.some(t => t.action === "trash")) {
      this.trashSnapshotInvalidated = true;
      affected.add("junk");
    }
    const invalidated = crossScopeInvalidations(affected);
    if (invalidated.includes("junk")) this.legacySnapshots.clear();
    this.snapshotStore.invalidateScopes(invalidated);
    this.plans.clear();

    const jobId = `job_clean_${randomUUID().slice(0, 12)}`;
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const ctrl = new AbortController();
    const startedAt = new Date(this.deps.nowMs()).toISOString();

    const job: CleanJob = {
      jobId,
      kind: "clean",
      runId,
      scanId: plan.scanId,
      status: "running",
      startedAt,
      progress: { done: 0, total: plan.resolvedTargets.length },
      results: [],
    };
    this.jobs.set(jobId, job);
    this.jobControllers.set(jobId, ctrl);
    this.activeMutatingJobId = jobId;
    this.trimJobs();

    const initialConfigRevision = cfg.configRevision;
    void this.runMutatingJob(
      job,
      runId,
      "cleaner",
      plan.planId,
      plan.scanId,
      plan.resolvedTargets,
      initialConfigRevision,
      ctrl.signal
    );

    return { jobId, runId };
  }

  startEmptyTrashJob(scanId: string, confirm: boolean): { jobId: string; runId: string } {
    if (confirm !== true) {
      throw new CleanerBadRequestError("清空废纸篓必须显式传入 confirm: true");
    }
    if (this.activeMutatingJobId) {
      throw new CleanerConflictError("已有清理任务正在执行中");
    }
    if (this.activeScanJobId || this.scanningLegacy) {
      throw new CleanerConflictError("当前正在扫描，请稍后再试");
    }
    if (this.trashSnapshotInvalidated) {
      throw new CleanerConflictError("废纸篓在扫描后已有新内容移入，请先重新扫描再清空");
    }

    const snap = this.getValidSnapshotOrThrow(scanId);
    if (!this.snapshotStore.isScopeValid("junk", snap.meta.configRevision)) {
      throw new CleanerConflictError("废纸篓扫描快照已过期，请重新扫描");
    }
    const trashItem = snap.junk.find((j) => j.categoryId === "trash");
    if (!trashItem || trashItem.authorizedTargets.length === 0) {
      throw new CleanerBadRequestError("废纸篓中无可清空的已扫描项目");
    }

    if (trashItem.isIgnored || !trashItem.allowedActions.includes("empty-trash") || !trashItem.hasFullDescendantManifest) {
      throw new CleanerBadRequestError("废纸篓已被保护、忽略或扫描不完整，未执行清空");
    }

    const target: CleanPlanTarget = {
      itemId: trashItem.id,
      scope: "junk",
      name: trashItem.name,
      path: trashItem.path,
      realPath: trashItem.realPath,
      action: "empty-trash",
      risk: "danger",
      estimatedBytes: trashItem.scannedBytes,
      authorizedTargets: trashItem.authorizedTargets,
      warnings: ["永久清空废纸篓不可恢复"],
    };

    const jobId = `job_trash_${randomUUID().slice(0, 12)}`;
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const ctrl = new AbortController();
    const job: CleanJob = {
      jobId,
      kind: "empty-trash",
      runId,
      scanId,
      status: "running",
      startedAt: new Date(this.deps.nowMs()).toISOString(),
      progress: { done: 0, total: 1, currentLabel: "废纸篓" },
      results: [],
    };
    this.jobs.set(jobId, job);
    this.jobControllers.set(jobId, ctrl);
    this.activeMutatingJobId = jobId;
    this.trimJobs();

    // Immediately invalidate junk scope so double-empty cannot run on same snapshot
    this.snapshotStore.invalidateScopes(["junk"]);
    this.plans.clear();
    this.legacySnapshots.delete("trash");

    void this.runMutatingJob(
      job,
      runId,
      "empty_trash",
      null,
      scanId,
      [target],
      snap.meta.configRevision,
      ctrl.signal
    );

    return { jobId, runId };
  }

  private async runMutatingJob(
    job: CleanJob,
    runId: string,
    source: "cleaner" | "empty_trash",
    planId: string | null,
    scanId: string,
    targets: CleanPlanTarget[],
    initialConfigRevision: string,
    signal: AbortSignal
  ): Promise<void> {
    let recorded = false;
    const results: CleanJobItemResult[] = [];
    job.results = results;
    let succeededCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let canceledCount = 0;
    let purgedEstimatedBytes = 0;
    let trashedEstimatedBytes = 0;

    try {
      const diskBefore = await getVolumeStats(this.deps.homeDir, this.deps);
      job.diskBeforeAvailable = diskBefore.availableBytes;

      this.store.createCleanupRun({
        runId,
        planId,
        scanId,
        source,
        startedAt: job.startedAt,
        totalTargets: targets.length,
        diskBeforeAvailable: diskBefore.availableBytes,
      });

      recorded = true;
      for (let i = 0; i < targets.length; i++) {
        const tgt = targets[i];
        job.progress = { done: i, total: targets.length, currentLabel: tgt.name };

        const currentCfg = this.getCurrentConfig();
        if (signal.aborted || currentCfg.configRevision !== initialConfigRevision) {
          const reason = signal.aborted ? "任务已取消" : "配置已变更，暂停后续未执行目标";
          const res: CleanJobItemResult = {
            itemId: tgt.itemId,
            scope: tgt.scope,
            name: tgt.name,
            path: tgt.path,
            action: tgt.action,
            estimatedBytes: tgt.estimatedBytes,
            status: "canceled",
            errorCode: signal.aborted ? "CANCELED" : "CONFIG_CHANGED",
            errorMessage: reason,
          };
          results.push(res);
          canceledCount++;
          this.store.recordCleanupItem({
            runId,
            itemId: res.itemId,
            scope: res.scope,
            itemName: res.name,
            targetPath: res.path,
            action: res.action,
            estimatedBytes: res.estimatedBytes,
            status: res.status,
            errorCode: res.errorCode,
            errorMessage: res.errorMessage,
          });
          continue;
        }

        const itemRes = await executePlanTarget(tgt, currentCfg, this.deps, signal);
        results.push(itemRes);


        if (itemRes.status === "succeeded") {
          succeededCount++;
          if (itemRes.action === "trash") {
            trashedEstimatedBytes += itemRes.estimatedBytes;
          } else if (
            itemRes.action === "purge" ||
            itemRes.action === "ollama-rm" ||
            itemRes.action === "empty-trash"
          ) {
            purgedEstimatedBytes += itemRes.estimatedBytes;
          }
        } else if (itemRes.status === "failed") {
          failedCount++;
        } else if (itemRes.status === "skipped") {
          skippedCount++;
        } else {
          canceledCount++;
        }

        this.store.recordCleanupItem({
          runId,
          itemId: itemRes.itemId,
          scope: itemRes.scope,
          itemName: itemRes.name,
          targetPath: itemRes.path,
          action: itemRes.action,
          estimatedBytes: itemRes.estimatedBytes,
          status: itemRes.status,
          errorCode: itemRes.errorCode,
          errorMessage: itemRes.errorMessage,
        });
      }

      const diskAfter = await getVolumeStats(this.deps.homeDir, this.deps);
      job.diskAfterAvailable = diskAfter.availableBytes;
      // Only record volume delta when comparing the same mount point (Astra Round-2 P1-4)
      const sameMount = diskBefore.mountPoint === diskAfter.mountPoint;
      const delta =
        sameMount && diskBefore.availableBytes > 0 && diskAfter.availableBytes > 0
          ? diskAfter.availableBytes - diskBefore.availableBytes
          : null;
      job.observedVolumeDeltaBytes = delta;
      job.results = results;
      job.progress = { done: targets.length, total: targets.length, currentLabel: "已完成" };

      let finalStatus: "completed" | "partial" | "failed" | "canceled";
      if (canceledCount === targets.length) finalStatus = "canceled";
      else if (succeededCount === targets.length) finalStatus = "completed";
      else if (succeededCount > 0) finalStatus = "partial";
      else if (failedCount > 0) finalStatus = "failed";
      else finalStatus = canceledCount > 0 ? "canceled" : "partial";
      job.status = finalStatus;

      const finishedAt = new Date(this.deps.nowMs()).toISOString();
      job.finishedAt = finishedAt;
      this.store.finishCleanupRun(runId, {
        finishedAt,
        status: finalStatus,
        succeededCount,
        failedCount,
        skippedCount,
        canceledCount,
        purgedEstimatedBytes,
        trashedEstimatedBytes,
        diskAfterAvailable: diskAfter.availableBytes,
        observedVolumeDelta: delta,
      });
      this.store.pruneCleanupHistory(90, 500);
    } catch (err) {
      const finishedAt = new Date(this.deps.nowMs()).toISOString();
      job.status = "failed";
      job.error = (err as Error).message;
      job.finishedAt = finishedAt;
      if (recorded) {
        try {
          this.store.finishCleanupRun(runId, {
            finishedAt,
            status: "failed",
            succeededCount,
            failedCount: Math.max(1, failedCount),
            skippedCount,
            canceledCount,
            purgedEstimatedBytes,
            trashedEstimatedBytes,
          });
        } catch {
          job.error += "（历史记录写入失败）";
        }
      }
    } finally {
      if (this.activeMutatingJobId === job.jobId) {
        this.activeMutatingJobId = null;
      }
    }
  }

  /**
   * Unified legacy cache bridge (Astra P0-3 & Round-2 P0-3).
   * Preserves exact original 5 categories and response shape while enforcing
   * global concurrency lock, snapshot authorization for Trash, and no mixed Trash batching.
   */
  async scanLegacyCaches(): Promise<CacheCategoryInfo[]> {
    if (this.activeMutatingJobId || this.activeScanJobId || this.scanningLegacy) {
      throw new CleanerConflictError("已有扫描或清理任务正在进行");
    }
    this.scanningLegacy = true;
    this.legacySnapshots.clear();
    try {
      const scan = await collectLegacyCaches(this.getEffectiveHomeDir(), this.deps.nowMs);
      this.legacySnapshots = scan.snapshots;
      this.trashSnapshotInvalidated = false;
      return scan.categories;
    } finally {
      this.scanningLegacy = false;
    }
  }

  async cleanLegacyCaches(ids: string[], scanId?: string): Promise<CacheCleanResult> {
    const specs = getLegacyCacheSpecs();
    const specMap = new Map(specs.map((s) => [s.id, s]));
    const requestedIds = Array.from(
      new Set((Array.isArray(ids) ? ids : []).map((id) => String(id).trim()))
    );

    for (const id of requestedIds) {
      if (!specMap.has(id)) {
        throw new Error(`Unsupported cache category: ${id}`);
      }
    }

    // Astra Round-2 P0-3: reject mixed batch containing trash alongside other categories
    if (requestedIds.includes("trash") && requestedIds.length > 1) {
      throw new CleanerBadRequestError("清空废纸篓必须独立执行，不能与其他缓存分类同时清理");
    }

    if (this.activeMutatingJobId || this.activeScanJobId || this.scanningLegacy) {
      throw new CleanerConflictError("已有扫描或清理任务正在进行");
    }
    if (!requestedIds.length) throw new CleanerBadRequestError("请至少选择一项缓存");
    for (const id of requestedIds) {
      const snap = this.legacySnapshots.get(id);
      if (!snap || (scanId !== undefined && scanId !== snap.scanId) || (id === "trash" && this.trashSnapshotInvalidated) ||
          this.deps.nowMs() - snap.capturedAtMs >= SNAPSHOT_SCOPE_TTL_MS) {
        throw new CleanerConflictError("缓存快照已失效，请先重新扫描");
      }
    }

    const lockId = `legacy_${randomUUID().slice(0, 8)}`;
    const runId = `run_${randomUUID().slice(0, 12)}`;
    this.activeMutatingJobId = lockId;

    try {
      this.snapshotStore.invalidateScopes(["junk"]);
      this.plans.clear();
      const snapshots = new Map(this.legacySnapshots);
      for (const id of requestedIds) this.legacySnapshots.delete(id);
      const cfg = this.getCurrentConfig();
      const effectiveHome = this.getEffectiveHomeDir();
      const hardDenyPaths = await resolveProtectedPaths(
        this.deps.hardDenyPaths ?? getDefaultHardDenyPaths(effectiveHome, this.deps.cwd)
      );
      const protectedPaths = await resolveProtectedPaths([...cfg.excludePaths, ...cfg.ignoredItemPaths]);
      const results: CacheCleanResult["results"] = [];
      let totalFreed = 0;

      this.store.createCleanupRun({
        runId,
        source: "legacy_cache",
        startedAt: new Date(this.deps.nowMs()).toISOString(),
        totalTargets: requestedIds.length,
      });

      let succeededCats = 0;
      let failedCats = 0;

      for (const id of requestedIds) {
        const spec = specMap.get(id)!;
        const { freedBytes, removedEntries, errors } = await purgeLegacyCategory(
          snapshots.get(id)!, protectedPaths, hardDenyPaths
        );
        totalFreed += freedBytes;
        if (errors === 0) succeededCats++;
        else failedCats++;
        results.push({ id, label: spec.label, freedBytes, removedEntries, errors });

        this.store.recordCleanupItem({
          runId,
          itemId: `legacy_${id}`,
          scope: "junk",
          itemName: spec.label,
          targetPath: id,
          action: id === "trash" ? "empty-trash" : "purge",
          estimatedBytes: freedBytes,
          status: errors === 0 ? "succeeded" : removedEntries > 0 ? "skipped" : "failed",
          errorCode: errors > 0 ? "LEGACY_PARTIAL_ERROR" : "",
          errorMessage: errors > 0 ? `${errors} 项跳过或失败` : "",
        });
      }

      this.store.finishCleanupRun(runId, {
        finishedAt: new Date(this.deps.nowMs()).toISOString(),
        status: failedCats === 0 ? "completed" : succeededCats > 0 ? "partial" : "failed",
        succeededCount: succeededCats,
        failedCount: failedCats,
        skippedCount: 0,
        canceledCount: 0,
        purgedEstimatedBytes: totalFreed,
        trashedEstimatedBytes: 0,
      });

      this.store.pruneCleanupHistory(90, 500);
      return {
        ok: results.every((r) => !r.errors),
        freedBytes: totalFreed,
        results,
      };
    } finally {
      if (this.activeMutatingJobId === lockId) {
        this.activeMutatingJobId = null;
      }
    }
  }

  async revealItem(scanId: string, id: string): Promise<void> {
    const snap = this.getValidSnapshotOrThrow(scanId);
    const item = lookupInternalItem(snap, id);
    if (!item) throw new CleanerNotFoundError("未找到目标条目");
    if (item.path.includes("ollama://")) {
      throw new CleanerBadRequestError("Ollama 虚拟条目不支持在 Finder 中定位");
    }
    await revealPathInFinder(item.path, this.deps);
  }

  setIgnored(scanId: string, id: string, ignored: boolean): { ignoredItemPaths: string[] } {
    const snap = this.getValidSnapshotOrThrow(scanId);
    const item = lookupInternalItem(snap, id);
    if (!item) throw new CleanerNotFoundError("未找到目标条目");
    const cfg = this.getCurrentConfig();
    const key = path.resolve(item.realPath);
    const nextList = ignored
      ? Array.from(new Set([...cfg.ignoredItemPaths, key]))
      : cfg.ignoredItemPaths.filter((p) => path.resolve(p) !== key);
    const saved = this.updateConfig({ ignoredItemPaths: nextList });
    return { ignoredItemPaths: saved.ignoredItemPaths };
  }

  updateConfig(patch: Partial<CleanerConfig>): CleanerConfig {
    for (const paths of [patch.projectRoots, patch.modelRoots, patch.excludePaths, patch.ignoredItemPaths]) {
      if (paths !== undefined && (!Array.isArray(paths) || paths.some(p =>
        typeof p !== "string" || !path.isAbsolute(p.trim()) || p.includes("\0") ||
        path.resolve(p.trim()) === path.parse(path.resolve(p.trim())).root))) {
        throw new CleanerBadRequestError("请填写有效的绝对路径，不允许磁盘根目录");
      }
    }
    if (this.activeMutatingJobId || this.scanningLegacy || this.activeScanJobId) {
      throw new CleanerConflictError("请在扫描或清理任务结束后修改配置");
    }
    const current = this.getCurrentConfig();
    const merged = normalizeCleanerConfig(
      {
        ...current,
        ...patch,
        configRevision: `rev_${randomUUID().slice(0, 12)}`,
      },
      { ...current, excludePaths: getDefaultCleanerConfig(this.deps.homeDir, this.deps.cwd).excludePaths }
    );
    const saved = this.saveCleanerConfig(merged);
    this.snapshotStore.invalidateIfConfigChanged(saved.configRevision);
    this.legacySnapshots.clear();
    this.plans.clear();
    return saved;
  }

  getHistory(limit = 50): CleanupHistorySummary {
    return this.store.getCleanupHistory(limit);
  }

  clearHistory(): void {
    if (this.activeMutatingJobId) throw new CleanerConflictError("请在清理任务结束后清空历史");
    this.store.clearCleanupHistory();
  }
}
