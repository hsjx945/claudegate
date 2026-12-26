import fs from "node:fs";
import path from "node:path";
import type { CleanerConfig } from "../config.js";
import {
  ageDaysFromMs,
  captureAncestorChain,
  captureFileIdentity,
  checkBidirectionalProtection,
  execGitReadOnly,
  getDefaultHardDenyPaths,
  isPermissionError,
  isSameOrChild,
  measureDirectoryBytes,
  resolveProtectedPaths,
  safeRealpath,
  stableItemId,
} from "./size-utils.js";
import type {
  CleanerDeps,
  DeleteAction,
  InternalDependencyItem,
  InternalIdleProjectItem,
  ProjectGitStatus,
  RiskLevel,
  ScopeScanResult,
} from "./types.js";

const PROJECT_MARKERS = new Set([
  ".git",
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "requirements.txt",
  "go.mod",
  "Package.swift",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "pubspec.yaml",
  "CMakeLists.txt",
]);

const SKIP_ACTIVITY_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".turbo",
  ".vite",
  ".parcel-cache",
  ".svelte-kit",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".build",
  "DerivedData",
  ".gradle",
  ".dart_tool",
  "dist",
  "build",
]);

const SENSITIVE_NAME_EXACT = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
]);
const SENSITIVE_EXTS = [".sqlite", ".sqlite3", ".db", ".pem", ".key"];

const ACTIVITY_MAX_DEPTH = 4;
const ACTIVITY_MAX_FILES = 1500;
const ACTIVITY_BUDGET_MS = 1500;

async function hasProjectMarker(dir: string): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(dir);
    return entries.some((n) => PROJECT_MARKERS.has(n));
  } catch {
    return false;
  }
}

async function listSensitiveRootFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const found: string[] = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (
        SENSITIVE_NAME_EXACT.has(lower) ||
        SENSITIVE_EXTS.some((ext) => lower.endsWith(ext))
      ) {
        found.push(ent.name);
      }
    }
    return found.sort();
  } catch {
    return [];
  }
}

async function computeSourceActivity(
  dir: string,
  budgetMs = ACTIVITY_BUDGET_MS
): Promise<{ latestMtimeMs: number; truncated: boolean; permissionDenied: boolean }> {
  const deadlineMs = Date.now() + budgetMs;
  let latestMtimeMs = 0;
  let visited = 0;
  let truncated = false;
  let permissionDenied = false;

  const walk = async (cur: string, depth: number): Promise<void> => {
    if (truncated || Date.now() > deadlineMs) {
      truncated = true;
      return;
    }
    if (depth > ACTIVITY_MAX_DEPTH) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch (err) {
      if (isPermissionError(err)) permissionDenied = true;
      truncated = true;
      return;
    }

    for (const ent of entries) {
      if (truncated || Date.now() > deadlineMs) {
        truncated = true;
        return;
      }
      if (SKIP_ACTIVITY_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;

      const full = path.join(cur, ent.name);
      visited++;
      if (visited > ACTIVITY_MAX_FILES) {
        truncated = true;
        return;
      }

      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else {
        try {
          const st = await fs.promises.lstat(full);
          if (st.mtimeMs > latestMtimeMs) {
            latestMtimeMs = st.mtimeMs;
          }
        } catch (err) {
          if (isPermissionError(err)) permissionDenied = true;
        }
      }
    }
  };

  await walk(dir, 0);
  if (latestMtimeMs === 0) {
    try {
      const st = await fs.promises.lstat(dir);
      latestMtimeMs = st.mtimeMs;
    } catch {
      latestMtimeMs = 0;
    }
  }
  return { latestMtimeMs, truncated, permissionDenied };
}

async function auditProjectGit(
  projectDir: string,
  projectRealPath: string,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<{ status: ProjectGitStatus; timedOut: boolean; error: boolean }> {
  const ignoredSensitiveFiles = await listSensitiveRootFiles(projectDir);
  const dotGitPath = path.join(projectDir, ".git");
  let dotGitKind: "dir" | "file" | "missing" = "missing";
  try {
    const st = await fs.promises.lstat(dotGitPath);
    dotGitKind = st.isDirectory() ? "dir" : st.isFile() ? "file" : "missing";
  } catch {
    dotGitKind = "missing";
  }

  let hasSubmodules = dotGitKind === "file";
  try {
    await fs.promises.lstat(path.join(projectDir, ".gitmodules"));
    hasSubmodules = true;
  } catch {
    // no .gitmodules
  }

  if (dotGitKind === "missing") {
    return {
      timedOut: false,
      error: false,
      status: {
        gitAuditState: "not_repo",
        topLevelPath: null,
        hasRemote: false,
        branch: null,
        dirtyCount: 0,
        unpushedCurrentBranch: 0,
        unpushedAllBranches: 0,
        stashCount: 0,
        hasWorktrees: false,
        hasSubmodules,
        ignoredSensitiveFiles,
        lastCommitAt: null,
      },
    };
  }

  // Must use --show-toplevel (never --is-inside-work-tree) per Astra P1-2
  const topRes = await execGitReadOnly(projectDir, ["rev-parse", "--show-toplevel"], deps, signal);
  if (topRes.aborted) {
    return {
      timedOut: false,
      error: false,
      status: {
        gitAuditState: "unknown",
        topLevelPath: null,
        hasRemote: false,
        branch: null,
        dirtyCount: 0,
        unpushedCurrentBranch: 0,
        unpushedAllBranches: 0,
        stashCount: 0,
        hasWorktrees: false,
        hasSubmodules,
        ignoredSensitiveFiles,
        lastCommitAt: null,
        auditError: "aborted",
      },
    };
  }
  if (topRes.timedOut || topRes.code !== 0) {
    return {
      timedOut: Boolean(topRes.timedOut),
      error: true,
      status: {
        gitAuditState: "unknown",
        topLevelPath: null,
        hasRemote: false,
        branch: null,
        dirtyCount: 0,
        unpushedCurrentBranch: 0,
        unpushedAllBranches: 0,
        stashCount: 0,
        hasWorktrees: false,
        hasSubmodules,
        ignoredSensitiveFiles,
        lastCommitAt: null,
        auditError: topRes.timedOut ? "git_toplevel_timeout" : topRes.stderr.trim() || "git_toplevel_failed",
      },
    };
  }

  const topRaw = topRes.stdout.trim();
  const topReal = (await safeRealpath(topRaw)) ?? path.resolve(topRaw);
  if (topReal !== projectRealPath) {
    return {
      timedOut: false,
      error: false,
      status: {
        gitAuditState: "not_repo",
        topLevelPath: topReal,
        hasRemote: false,
        branch: null,
        dirtyCount: 0,
        unpushedCurrentBranch: 0,
        unpushedAllBranches: 0,
        stashCount: 0,
        hasWorktrees: false,
        hasSubmodules,
        ignoredSensitiveFiles,
        lastCommitAt: null,
      },
    };
  }

  const [
    branchRes,
    remoteRes,
    statusRes,
    unpushedCurRes,
    unpushedAllRes,
    stashRes,
    worktreeRes,
    logRes,
  ] = await Promise.all([
    execGitReadOnly(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"], deps, signal),
    execGitReadOnly(projectDir, ["remote"], deps, signal),
    execGitReadOnly(projectDir, ["status", "--porcelain"], deps, signal),
    execGitReadOnly(projectDir, ["rev-list", "--count", "@{u}..HEAD"], deps, signal),
    execGitReadOnly(projectDir, ["rev-list", "--branches", "--not", "--remotes", "--count"], deps, signal),
    execGitReadOnly(projectDir, ["stash", "list"], deps, signal),
    execGitReadOnly(projectDir, ["worktree", "list", "--porcelain"], deps, signal),
    execGitReadOnly(projectDir, ["log", "-1", "--format=%ct"], deps, signal),
  ]);

  const anyTimedOut = [
    branchRes,
    remoteRes,
    statusRes,
    unpushedAllRes,
    stashRes,
    worktreeRes,
    logRes,
  ].some((r) => r.timedOut);

  const criticalFailed =
    statusRes.code !== 0 ||
    remoteRes.code !== 0 ||
    unpushedAllRes.code !== 0 ||
    stashRes.code !== 0 ||
    worktreeRes.code !== 0;

  if (anyTimedOut || criticalFailed) {
    const failedReason = anyTimedOut
      ? "git_audit_timeout"
      : (statusRes.stderr || remoteRes.stderr || unpushedAllRes.stderr || stashRes.stderr || worktreeRes.stderr).trim() ||
        "git_audit_failed";
    return {
      timedOut: anyTimedOut,
      error: true,
      status: {
        gitAuditState: "unknown",
        topLevelPath: topReal,
        hasRemote: remoteRes.code === 0 ? remoteRes.stdout.trim().length > 0 : false,
        branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
        dirtyCount: statusRes.code === 0 ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length : 0,
        unpushedCurrentBranch: -1,
        unpushedAllBranches: -1,
        stashCount: stashRes.code === 0 ? stashRes.stdout.split(/\r?\n/).filter(Boolean).length : 0,
        hasWorktrees: false,
        hasSubmodules,
        ignoredSensitiveFiles,
        lastCommitAt: null,
        auditError: failedReason,
      },
    };
  }

  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
  const hasRemote = remoteRes.stdout.trim().length > 0;
  const dirtyCount = statusRes.stdout.split(/\r?\n/).filter(Boolean).length;
  const unpushedCurrentBranch =
    unpushedCurRes.code === 0 && /^\d+$/.test(unpushedCurRes.stdout.trim())
      ? Number(unpushedCurRes.stdout.trim())
      : -1;
  const unpushedAllBranches = /^\d+$/.test(unpushedAllRes.stdout.trim())
    ? Number(unpushedAllRes.stdout.trim())
    : -1;
  const stashCount = stashRes.stdout.split(/\r?\n/).filter(Boolean).length;
  const worktreeCount = worktreeRes.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree ")).length;
  const commitSec =
    logRes.code === 0 && /^\d+$/.test(logRes.stdout.trim())
      ? Number(logRes.stdout.trim())
      : 0;

  return {
    timedOut: false,
    error: false,
    status: {
      gitAuditState: "ok",
      topLevelPath: topReal,
      hasRemote,
      branch,
      dirtyCount,
      unpushedCurrentBranch,
      unpushedAllBranches,
      stashCount,
      hasWorktrees: worktreeCount > 1,
      hasSubmodules,
      ignoredSensitiveFiles,
      lastCommitAt: commitSec > 0 ? new Date(commitSec * 1000).toISOString() : null,
    },
  };
}

export async function scanProjects(
  config: CleanerConfig,
  deps: CleanerDeps,
  dependencies: InternalDependencyItem[],
  signal?: AbortSignal
): Promise<ScopeScanResult<InternalIdleProjectItem>> {
  const items: InternalIdleProjectItem[] = [];
  const warnings: string[] = [];
  let scannedCount = 0;
  let skippedCount = 0;
  let timedOutCount = 0;
  let errorCount = 0;
  let permissionDeniedCount = 0;

  const hardDenyPaths = await resolveProtectedPaths(
    deps.hardDenyPaths ?? getDefaultHardDenyPaths(deps.homeDir, deps.cwd)
  );
  const protectedPaths = await resolveProtectedPaths(config.excludePaths);
  const ignoredPaths = new Set(await resolveProtectedPaths(config.ignoredItemPaths));
  const nowMs = deps.nowMs();

  for (const rawRoot of config.projectRoots) {
    if (signal?.aborted) break;
    const rootResolved = path.resolve(rawRoot);
    const rootId = await captureFileIdentity(rootResolved);
    if (!rootId || rootId.kind !== "directory") {
      skippedCount++;
      continue;
    }

    let topEntries: fs.Dirent[];
    try {
      topEntries = await fs.promises.readdir(rootResolved, { withFileTypes: true });
    } catch (err) {
      if (isPermissionError(err)) permissionDeniedCount++;
      else errorCount++;
      continue;
    }

    const projectDirs: string[] = [];
    for (const ent of topEntries) {
      if (ent.name.startsWith(".") || ent.isSymbolicLink() || !ent.isDirectory()) continue;
      const candidate = path.join(rootResolved, ent.name);
      if (await hasProjectMarker(candidate)) {
        projectDirs.push(candidate);
        continue;
      }
      // At most 1 level deeper if container folder holds sub-projects
      try {
        const subEntries = await fs.promises.readdir(candidate, { withFileTypes: true });
        let foundSub = false;
        for (const sub of subEntries) {
          if (sub.name.startsWith(".") || sub.isSymbolicLink() || !sub.isDirectory()) continue;
          const subPath = path.join(candidate, sub.name);
          if (await hasProjectMarker(subPath)) {
            projectDirs.push(subPath);
            foundSub = true;
          }
        }
        if (!foundSub) {
          projectDirs.push(candidate);
        }
      } catch (err) {
        if (isPermissionError(err)) permissionDeniedCount++;
        else errorCount++;
      }
    }

    await Promise.all(
      projectDirs.map(async (projectDir) => {
        if (signal?.aborted) return;
        const identity = await captureFileIdentity(projectDir);
        const realPath = await safeRealpath(projectDir);
        if (!identity || !realPath || identity.kind !== "directory") {
          skippedCount++;
          return;
        }

        const ancestor = await captureAncestorChain(rootResolved, projectDir);
        const [sizeRes, gitRes, activity] = await Promise.all([
          measureDirectoryBytes(projectDir, deps, signal),
          auditProjectGit(projectDir, realPath, deps, signal),
          computeSourceActivity(projectDir),
        ]);

        if (sizeRes.timedOut) timedOutCount++;
        if (sizeRes.error) errorCount++;
        if (sizeRes.permissionDenied || activity.permissionDenied) permissionDeniedCount++;
        if (gitRes.timedOut) timedOutCount++;
        if (gitRes.error) errorCount++;

        const linkedDeps = dependencies.filter((d) => isSameOrChild(realPath, d.realPath));
        const dependencyScannedBytes = linkedDeps.reduce((sum, d) => sum + d.scannedBytes, 0);
        const sourceScannedBytes = Math.max(0, sizeRes.sizeBytes - dependencyScannedBytes);

        const commitMs = gitRes.status.lastCommitAt
          ? Date.parse(gitRes.status.lastCommitAt)
          : 0;
        const lastActiveMs = Math.max(commitMs, activity.latestMtimeMs);
        const ageDays = ageDaysFromMs(lastActiveMs, nowMs);

        const protCheck = checkBidirectionalProtection(realPath, protectedPaths, hardDenyPaths);
        const isIgnored = ignoredPaths.has(realPath) || ignoredPaths.has(path.resolve(projectDir));

        const g = gitRes.status;
        const dangerReasons: string[] = [];
        if (g.gitAuditState === "unknown") dangerReasons.push(`Git 检查失败(${g.auditError ?? "unknown"})`);
        if (g.gitAuditState === "not_repo") dangerReasons.push("非 Git 仓库");
        if (g.gitAuditState === "ok") {
          if (!g.hasRemote) dangerReasons.push("无远程 remote");
          if (g.dirtyCount > 0) dangerReasons.push(`${g.dirtyCount} 个未提交改动`);
          if (g.unpushedCurrentBranch === -1) dangerReasons.push("当前分支未追踪远程");
          else if (g.unpushedCurrentBranch > 0) dangerReasons.push(`当前分支 ${g.unpushedCurrentBranch} 个未推送提交`);
          if (g.unpushedAllBranches > 0) dangerReasons.push(`本地分支存在 ${g.unpushedAllBranches} 个未推送提交`);
          if (g.stashCount > 0) dangerReasons.push(`${g.stashCount} 个 stash`);
          if (g.hasWorktrees) dangerReasons.push("存在额外 worktree");
          if (g.hasSubmodules) dangerReasons.push("含 submodule/外置 .git");
        }
        if (g.ignoredSensitiveFiles.length > 0) {
          dangerReasons.push(`含敏感忽略文件: ${g.ignoredSensitiveFiles.slice(0, 3).join(", ")}`);
        }
        if (activity.truncated) {
          dangerReasons.push("活跃度扫描未完整（达到文件/深度/时间上限）");
        }

        let risk: RiskLevel;
        let riskReason: string;
        let defaultAction: DeleteAction | null = null;
        let allowedActions: DeleteAction[] = ["trash"];
        let isProtected = false;
        let protectedReason: string | undefined;

        if (!ancestor.ok) {
          isProtected = true;
          protectedReason = ancestor.reason;
          risk = "protected";
          riskReason = "祖先路径异常，禁止处理";
          allowedActions = [];
        } else if (protCheck.blocked) {
          isProtected = true;
          protectedReason = `${protCheck.reason}:${protCheck.matchedPath}`;
          risk = "protected";
          riskReason = "命中保护/排除路径（或内部含受保护子目录），禁止整项目清理";
          allowedActions = [];
        } else if (dangerReasons.length > 0) {
          risk = "danger";
          riskReason = dangerReasons.join("；");
        } else if (ageDays >= config.staleThresholdDays) {
          risk = "caution";
          riskReason = `已闲置 ${ageDays} 天，Git 干净且已同步远程（仍默认移入废纸篓，不自动勾选）`;
        } else {
          risk = "low";
          riskReason = `近期活跃（${ageDays} 天前），Git 状态干净`;
        }

        scannedCount++;
        items.push({
          id: stableItemId("proj", realPath),
          scope: "projects",
          name: path.relative(rootResolved, projectDir) || path.basename(projectDir),
          path: projectDir,
          realPath,
          allowedRootPath: rootResolved,
          gitStatus: g,
          activityTruncated: activity.truncated,
          scannedBytes: sizeRes.sizeBytes,
          dependencyScannedBytes,
          sourceScannedBytes,
          dependencyItemIds: linkedDeps.map((d) => d.id),
          lastModifiedAt: new Date(lastActiveMs || identity.mtimeMs).toISOString(),
          ageDays,
          risk,
          riskReason,
          defaultAction,
          allowedActions,
          isProtected,
          protectedReason,
          isIgnored,
          hasFullDescendantManifest: false,
          authorizedTargets: [
            {
              targetId: stableItemId("tgt", realPath),
              path: projectDir,
              realPath,
              allowedRootPath: rootResolved,
              allowedRootIdentity: rootId,
              identity,
              ancestorChain: ancestor.chain,
              scannedBytes: sizeRes.sizeBytes,
              hasFullDescendantManifest: false,
            },
          ],
        });
      })
    );
  }

  items.sort((a, b) => b.scannedBytes - a.scannedBytes);
  return {
    items,
    stats: {
      scannedCount,
      skippedCount,
      timedOutCount,
      errorCount,
      permissionDeniedCount,
      warnings,
    },
  };
}
