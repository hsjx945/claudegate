import fs from "node:fs";
import path from "node:path";
import type { CleanerConfig } from "../config.js";
import {
  ageDaysFromMs,
  captureAncestorChain,
  captureFileIdentity,
  checkBidirectionalProtection,
  execGitReadOnly,
  FULL_MANIFEST_MAX_DEPTH,
  FULL_MANIFEST_MAX_ENTRIES,
  getDefaultHardDenyPaths,
  isPermissionError,
  measureDirectoryBytes,
  resolveProtectedPaths,
  safeRealpath,
  stableItemId,
} from "./size-utils.js";
import type {
  AuditState,
  CleanerDeps,
  DeleteAction,
  EcosystemId,
  InternalDependencyItem,
  RiskLevel,
  ScopeScanResult,
} from "./types.js";

interface ArtifactRule {
  dirName: string;
  ecosystem: EcosystemId;
  markers: string[];
  matchAnyExt?: string;
  risk: RiskLevel;
  defaultAction: DeleteAction | null;
  allowedActions: DeleteAction[];
  reconstructHint: string;
  riskReason: string;
}

/**
 * Astra Round-2 P0-1 strict immediate-parent marker rules.
 * Marker MUST reside in the immediate parent directory of the candidate artifact.
 */
const ARTIFACT_RULES: ArtifactRule[] = [
  // Safe Python caches (direct purge allowed only after deep audit + full manifest)
  {
    dirName: "__pycache__",
    ecosystem: "python",
    markers: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"],
    matchAnyExt: ".py",
    risk: "safe",
    defaultAction: "purge",
    allowedActions: ["purge", "trash"],
    reconstructHint: "Python 运行时自动生成",
    riskReason: "Python 字节码缓存，完成保护检查后可清理",
  },
  {
    dirName: ".pytest_cache",
    ecosystem: "python",
    markers: ["pyproject.toml", "pytest.ini", "setup.cfg", "requirements.txt", "conftest.py"],
    risk: "safe",
    defaultAction: "purge",
    allowedActions: ["purge", "trash"],
    reconstructHint: "pytest 自动生成",
    riskReason: "pytest 测试缓存，完成保护检查后可清理",
  },
  {
    dirName: ".mypy_cache",
    ecosystem: "python",
    markers: ["pyproject.toml", "mypy.ini", "setup.cfg", "requirements.txt"],
    risk: "safe",
    defaultAction: "purge",
    allowedActions: ["purge", "trash"],
    reconstructHint: "mypy 自动生成",
    riskReason: "mypy 类型检查缓存，完成保护检查后可清理",
  },
  {
    dirName: ".ruff_cache",
    ecosystem: "python",
    markers: ["pyproject.toml", "ruff.toml", ".ruff.toml", "requirements.txt"],
    risk: "safe",
    defaultAction: "purge",
    allowedActions: ["purge", "trash"],
    reconstructHint: "ruff 自动生成",
    riskReason: "ruff lint 缓存，完成保护检查后可清理",
  },

  // Low risk JS/frontend dependencies & framework caches (default Trash)
  {
    dirName: "node_modules",
    ecosystem: "node",
    markers: ["package.json"],
    risk: "low",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "npm install / pnpm install",
    riskReason: "Node 依赖目录（需确认无本地手工补丁或嵌套仓库），默认移入废纸篓",
  },
  ...[".next", ".turbo", ".vite", ".parcel-cache", ".nuxt", ".svelte-kit"].map(
    (dirName): ArtifactRule => ({
      dirName,
      ecosystem: "node",
      markers: ["package.json"],
      risk: "low",
      defaultAction: "trash",
      allowedActions: ["trash"],
      reconstructHint: "npm run build",
      riskReason: "前端框架构建缓存，默认移入废纸篓",
    })
  ),

  // Caution environments & compiled targets (default Trash, no auto-select)
  ...[".venv", "venv"].map(
    (dirName): ArtifactRule => ({
      dirName,
      ecosystem: "python",
      markers: ["pyproject.toml", "requirements.txt", "Pipfile", "setup.py"],
      risk: "caution",
      defaultAction: "trash",
      allowedActions: ["trash"],
      reconstructHint: "uv sync / pip install -r requirements.txt",
      riskReason: "Python 虚拟环境（请确认依赖清单完整），默认移入废纸篓",
    })
  ),
  {
    dirName: "target",
    ecosystem: "rust",
    markers: ["Cargo.toml"],
    risk: "caution",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "cargo build",
    riskReason: "Rust 构建产物（可能含需保留的可执行文件），默认移入废纸篓",
  },
  {
    dirName: "target",
    ecosystem: "java",
    markers: ["pom.xml"],
    risk: "caution",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "mvn compile",
    riskReason: "Maven 构建产物，默认移入废纸篓",
  },
  {
    dirName: ".build",
    ecosystem: "swift",
    markers: ["Package.swift"],
    risk: "caution",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "swift build",
    riskReason: "SwiftPM 构建目录，默认移入废纸篓",
  },
  {
    dirName: ".gradle",
    ecosystem: "java",
    markers: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
    risk: "caution",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "./gradlew build",
    riskReason: "Gradle 项目级缓存，默认移入废纸篓",
  },
  {
    dirName: ".dart_tool",
    ecosystem: "flutter",
    markers: ["pubspec.yaml"],
    risk: "caution",
    defaultAction: "trash",
    allowedActions: ["trash"],
    reconstructHint: "flutter pub get",
    riskReason: "Dart/Flutter 工具缓存，默认移入废纸篓",
  },
  ...["cmake-build-debug", "cmake-build-release"].map(
    (dirName): ArtifactRule => ({
      dirName,
      ecosystem: "cpp",
      markers: ["CMakeLists.txt"],
      risk: "caution",
      defaultAction: "trash",
      allowedActions: ["trash"],
      reconstructHint: "cmake --build",
      riskReason: "CMake 构建目录，默认移入废纸篓",
    })
  ),

  // Danger outputs (never auto-selected; manual Trash only)
  ...["dist", "out", "coverage"].map(
    (dirName): ArtifactRule => ({
      dirName,
      ecosystem: "node",
      markers: ["package.json"],
      risk: "danger",
      defaultAction: null,
      allowedActions: ["trash"],
      reconstructHint: "npm run build",
      riskReason: "可能包含唯一发布产物或静态资源，高风险默认不选",
    })
  ),
  {
    dirName: "build",
    ecosystem: "node",
    markers: ["package.json"],
    risk: "danger",
    defaultAction: null,
    allowedActions: ["trash"],
    reconstructHint: "npm run build",
    riskReason: "可能包含手工维护构建脚本或发布产物，高风险默认不选",
  },
  {
    dirName: "build",
    ecosystem: "java",
    markers: ["build.gradle", "build.gradle.kts"],
    risk: "danger",
    defaultAction: null,
    allowedActions: ["trash"],
    reconstructHint: "./gradlew build",
    riskReason: "可能包含发布包或签名前产物，高风险默认不选",
  },
  {
    dirName: "build",
    ecosystem: "flutter",
    markers: ["pubspec.yaml"],
    risk: "danger",
    defaultAction: null,
    allowedActions: ["trash"],
    reconstructHint: "flutter build",
    riskReason: "可能包含发布包，高风险默认不选",
  },
  {
    dirName: "bin",
    ecosystem: "go",
    markers: ["go.mod"],
    risk: "danger",
    defaultAction: null,
    allowedActions: ["trash"],
    reconstructHint: "go build",
    riskReason: "可能包含已编译二进制工具或手工脚本，高风险默认不选",
  },
];

const RULES_BY_DIR = new Map<string, ArtifactRule[]>();
for (const rule of ARTIFACT_RULES) {
  const existing = RULES_BY_DIR.get(rule.dirName) ?? [];
  existing.push(rule);
  RULES_BY_DIR.set(rule.dirName, existing);
}

const SKIP_WALK_DIRS = new Set([
  ".git",
  ".Spotlight-V100",
  ".Trashes",
  ".fseventsd",
  ".DS_Store",
]);

function matchImmediateRule(
  dirName: string,
  siblingNames: Set<string>
): { rule: ArtifactRule; markerFile: string } | null {
  const rules = RULES_BY_DIR.get(dirName);
  if (!rules) return null;
  for (const rule of rules) {
    for (const marker of rule.markers) {
      if (siblingNames.has(marker)) {
        return { rule, markerFile: marker };
      }
    }
    if (rule.matchAnyExt) {
      for (const name of siblingNames) {
        if (name.endsWith(rule.matchAnyExt)) {
          return { rule, markerFile: name };
        }
      }
    }
  }
  return null;
}

const DEFAULT_MAX_DEPTH = 5;

async function findEnclosingGitRoot(
  dir: string,
  allowedRoot: string,
  cache: Map<string, string | null>
): Promise<string | null> {
  let cur = path.resolve(dir);
  const root = path.resolve(allowedRoot);
  while (cur.startsWith(root)) {
    if (cache.has(cur)) return cache.get(cur)!;
    const gitPath = path.join(cur, ".git");
    try {
      await fs.promises.lstat(gitPath);
      cache.set(cur, cur);
      return cur;
    } catch {
      // continue upward
    }
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  cache.set(path.resolve(dir), null);
  return null;
}

export async function scanDependencies(
  config: CleanerConfig,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<ScopeScanResult<InternalDependencyItem>> {
  const items: InternalDependencyItem[] = [];
  const warnings: string[] = [];
  let scannedCount = 0;
  let skippedCount = 0;
  let timedOutCount = 0;
  let errorCount = 0;
  let permissionDeniedCount = 0;

  const hardDenyPaths = await resolveProtectedPaths(
    deps.hardDenyPaths ?? getDefaultHardDenyPaths(deps.homeDir, deps.cwd)
  );
  const protectedPaths = await resolveProtectedPaths([
    ...config.excludePaths,
  ]);
  const ignoredPaths = new Set(await resolveProtectedPaths(config.ignoredItemPaths));
  const gitRootCache = new Map<string, string | null>();
  const nowMs = deps.nowMs();

  for (const rawRoot of config.projectRoots) {
    if (signal?.aborted) break;
    const rootResolved = path.resolve(rawRoot);
    const rootReal = await safeRealpath(rootResolved);
    const rootId = await captureFileIdentity(rootResolved);
    if (!rootReal || !rootId || rootId.kind !== "directory") {
      skippedCount++;
      warnings.push(`项目根目录不存在或不可读: ${rawRoot}`);
      continue;
    }

    const candidates: Array<{
      candidatePath: string;
      parentDir: string;
      projectName: string;
      rule: ArtifactRule;
      markerFile: string;
    }> = [];

    const walk = async (curDir: string, depth: number): Promise<void> => {
      if (signal?.aborted || depth > DEFAULT_MAX_DEPTH) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(curDir, { withFileTypes: true });
      } catch (err) {
        if (isPermissionError(err)) {
          permissionDeniedCount++;
        } else {
          errorCount++;
        }
        return;
      }

      const siblingNames = new Set(entries.map((e) => e.name));
      for (const ent of entries) {
        if (signal?.aborted) return;
        if (SKIP_WALK_DIRS.has(ent.name)) continue;
        if (ent.isSymbolicLink() || !ent.isDirectory()) continue;

        const fullPath = path.join(curDir, ent.name);
        const match = matchImmediateRule(ent.name, siblingNames);
        if (match) {
          // Prune immediately on match during scan (Astra Round-2 P1-1)
          const relFromRoot = path.relative(rootResolved, curDir);
          const topSegment = relFromRoot ? relFromRoot.split(path.sep)[0] : path.basename(rootResolved);
          candidates.push({
            candidatePath: fullPath,
            parentDir: curDir,
            projectName: topSegment,
            rule: match.rule,
            markerFile: match.markerFile,
          });
          continue;
        }

        // Skip walking into DevDock's own excluded subtrees if exact match
        const real = await safeRealpath(fullPath);
        if (real && config.excludePaths.some((ex) => path.resolve(ex) === real)) {
          skippedCount++;
          continue;
        }
        await walk(fullPath, depth + 1);
      }
    };

    await walk(rootResolved, 0);

    await Promise.all(
      candidates.map(async (c) => {
        if (signal?.aborted) return;
        const identity = await captureFileIdentity(c.candidatePath);
        const realPath = await safeRealpath(c.candidatePath);
        if (!identity || !realPath || identity.kind !== "directory") {
          skippedCount++;
          return;
        }

        const ancestor = await captureAncestorChain(rootResolved, c.candidatePath);
        const sizeRes = await measureDirectoryBytes(c.candidatePath, deps, signal);
        if (sizeRes.timedOut) timedOutCount++;
        if (sizeRes.error) errorCount++;
        if (sizeRes.permissionDenied) permissionDeniedCount++;

        const protCheck = checkBidirectionalProtection(realPath, protectedPaths, hardDenyPaths);
        const isIgnored = ignoredPaths.has(realPath) || ignoredPaths.has(path.resolve(c.candidatePath));

        // Git tracked files check via strictly read-only adapter
        let hasGitTrackedFiles: boolean | null = null;
        let gitTrackedError = false;
        const gitRoot = await findEnclosingGitRoot(c.parentDir, rootResolved, gitRootCache);
        if (gitRoot) {
          const relToGit = path.relative(gitRoot, c.candidatePath);
          if (relToGit && !relToGit.startsWith("..")) {
            const lsRes = await execGitReadOnly(
              gitRoot,
              ["ls-files", "--", relToGit],
              deps,
              signal
            );
            if (lsRes.aborted) return;
            if (lsRes.timedOut) {
              timedOutCount++;
              gitTrackedError = true;
            } else if (lsRes.code !== 0) {
              errorCount++;
              gitTrackedError = true;
            } else {
              hasGitTrackedFiles = lsRes.stdout.trim().length > 0;
            }
          }
        }

        let risk: RiskLevel = c.rule.risk;
        let riskReason = c.rule.riskReason;
        let defaultAction: DeleteAction | null = c.rule.defaultAction;
        let allowedActions: DeleteAction[] = [...c.rule.allowedActions];
        let isProtected = false;
        let protectedReason: string | undefined;
        let deepAuditState: AuditState = "not_checked";
        let deepAuditReason: string | undefined = "扫描阶段已剪枝，执行前需完成深层嵌套仓库与保护路径审计";

        if (!ancestor.ok) {
          isProtected = true;
          protectedReason = ancestor.reason;
          risk = "protected";
          defaultAction = null;
          allowedActions = [];
          deepAuditState = "blocked";
          deepAuditReason = ancestor.reason;
        } else if (protCheck.blocked) {
          isProtected = true;
          protectedReason = `${protCheck.reason}:${protCheck.matchedPath}`;
          risk = "protected";
          riskReason = "命中保护/排除路径（或包含受保护子目录），禁止清理";
          defaultAction = null;
          allowedActions = [];
          deepAuditState = "blocked";
          deepAuditReason = protectedReason;
        } else if (hasGitTrackedFiles === true) {
          isProtected = true;
          protectedReason = "contains_git_tracked_files";
          risk = "protected";
          riskReason = "目录内包含 Git 跟踪文件，禁止自动/批量清理";
          defaultAction = null;
          allowedActions = [];
          deepAuditState = "blocked";
          deepAuditReason = "Git ls-files 检测到已跟踪文件";
        } else if (gitTrackedError) {
          risk = "danger";
          riskReason = "Git 跟踪状态检查失败或超时，禁止自动清理";
          defaultAction = null;
          allowedActions = [];
          deepAuditState = "incomplete";
          deepAuditReason = "git ls-files 失败或超时";
        } else if (sizeRes.timedOut || sizeRes.permissionDenied) {
          risk = risk === "safe" ? "caution" : risk;
          defaultAction = null;
          if (sizeRes.timedOut) riskReason = `${riskReason}（体积统计超时）`;
          if (sizeRes.permissionDenied) riskReason = `${riskReason}（部分子目录权限不足）`;
        }

        // Because scan prunes candidates, full descendant manifest is never true at scan time
        // and direct purge requires deep audit + full manifest in Phase 3.
        if (defaultAction === "purge") {
          defaultAction = "trash";
          allowedActions = allowedActions.filter((a) => a === "trash");
          if (c.rule.allowedActions.includes("purge")) {
            allowedActions.unshift("purge");
          }
        }

        const relDisplay = path.relative(rootResolved, c.candidatePath);
        scannedCount++;
        items.push({
          id: stableItemId("dep", realPath),
          scope: "dependencies",
          name: relDisplay || path.basename(c.candidatePath),
          path: c.candidatePath,
          realPath,
          allowedRootPath: rootResolved,
          projectName: c.projectName,
          projectRoot: c.parentDir,
          ecosystem: c.rule.ecosystem,
          artifactKind: c.rule.dirName,
          markerFile: c.markerFile,
          scannedBytes: sizeRes.sizeBytes,
          lastModifiedAt: new Date(identity.mtimeMs).toISOString(),
          ageDays: ageDaysFromMs(identity.mtimeMs, nowMs),
          risk,
          riskReason,
          defaultAction,
          allowedActions,
          isProtected,
          protectedReason,
          isIgnored,
          reconstructHint: c.rule.reconstructHint,
          hasGitTrackedFiles,
          hasNestedGitRepo: null,
          deepAuditState,
          deepAuditReason,
          hasFullDescendantManifest: false,
          authorizedTargets: [
            {
              targetId: stableItemId("tgt", realPath),
              path: c.candidatePath,
              realPath,
              allowedRootPath: rootResolved,
              allowedRootIdentity: rootId,
              identity,
              ancestorChain: ancestor.ok ? ancestor.chain : [],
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

/**
 * Stage-2 deep protection audit (Astra Round-2 P1-1).
 * Scans inside a pruned dependency candidate for nested `.git` repos, symlinks escaping root,
 * or protected/excluded descendant paths. Strictly read-only.
 */
export async function auditDependencyTarget(
  item: Pick<InternalDependencyItem, "path" | "realPath" | "hasGitTrackedFiles">,
  protectedPaths: string[],
  limits: { maxEntries?: number; maxDepth?: number; budgetMs?: number } = {},
  signal?: AbortSignal
): Promise<{
  state: AuditState;
  hasNestedGitRepo: boolean | null;
  hasFullDescendantManifest: boolean;
  reason?: string;
}> {
  if (item.hasGitTrackedFiles === true) {
    return {
      state: "blocked",
      hasNestedGitRepo: null,
      hasFullDescendantManifest: false,
      reason: "contains_git_tracked_files",
    };
  }

  const maxEntries = limits.maxEntries ?? FULL_MANIFEST_MAX_ENTRIES * 20;
  const maxDepth = limits.maxDepth ?? FULL_MANIFEST_MAX_DEPTH + 4;
  const deadlineMs = Date.now() + (limits.budgetMs ?? 5000);
  const resolvedProtected = await resolveProtectedPaths(protectedPaths);

  let visited = 0;
  let incomplete = false;
  let incompleteReason: string | undefined;
  let nestedGitFound = false;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (nestedGitFound || incomplete || signal?.aborted) return;
    if (Date.now() > deadlineMs) {
      incomplete = true;
      incompleteReason = "audit_timeout";
      return;
    }
    if (depth > maxDepth) {
      incomplete = true;
      incompleteReason = "audit_depth_limit";
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      incomplete = true;
      incompleteReason = isPermissionError(err) ? "audit_permission_denied" : "audit_read_error";
      return;
    }

    for (const ent of entries) {
      if (nestedGitFound || incomplete || signal?.aborted) return;
      visited++;
      if (visited > maxEntries) {
        incomplete = true;
        incompleteReason = "audit_entry_limit";
        return;
      }
      const full = path.join(dir, ent.name);
      if (ent.name === ".git") {
        nestedGitFound = true;
        return;
      }
      if (ent.isSymbolicLink()) continue;
      if (resolvedProtected.some((p) => path.resolve(full) === p)) {
        incomplete = false;
        nestedGitFound = false;
        throw Object.assign(new Error(`contains_protected_descendant:${full}`), {
          __auditBlocked: true,
        });
      }
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  };

  try {
    await walk(item.realPath, 0);
  } catch (err) {
    if ((err as { __auditBlocked?: boolean }).__auditBlocked) {
      return {
        state: "blocked",
        hasNestedGitRepo: false,
        hasFullDescendantManifest: false,
        reason: (err as Error).message,
      };
    }
    return {
      state: "incomplete",
      hasNestedGitRepo: null,
      hasFullDescendantManifest: false,
      reason: (err as Error).message,
    };
  }

  if (nestedGitFound) {
    return {
      state: "blocked",
      hasNestedGitRepo: true,
      hasFullDescendantManifest: false,
      reason: "contains_nested_git_repo",
    };
  }
  if (signal?.aborted || incomplete) {
    return {
      state: "incomplete",
      hasNestedGitRepo: null,
      hasFullDescendantManifest: false,
      reason: signal?.aborted ? "aborted" : incompleteReason,
    };
  }
  return {
    state: "passed",
    hasNestedGitRepo: false,
    hasFullDescendantManifest: visited <= FULL_MANIFEST_MAX_ENTRIES,
  };
}
