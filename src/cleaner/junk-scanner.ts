import fs from "node:fs";
import path from "node:path";
import type { CleanerConfig } from "../config.js";
import {
  ageDaysFromMs,
  captureAncestorChain,
  captureFileIdentity,
  checkBidirectionalProtection,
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
  AuthorizedTarget,
  CleanerDeps,
  DeleteAction,
  DescendantManifestEntry,
  InternalJunkItem,
  RiskLevel,
  ScopeScanResult,
  UsageEvidence,
  UsageState,
} from "./types.js";

interface JunkSpec {
  categoryId: string;
  categoryLabel: string;
  name: string;
  cleanMode: "children" | "entry" | "empty-trash";
  risk: RiskLevel;
  riskReason: string;
  defaultAction: DeleteAction | null;
  allowedActions: DeleteAction[];
  isManualOnly: boolean;
  reconstructHint?: string;
  browserProcessTokens?: string[];
  resolvePaths: (home: string) => Promise<string[]>;
}

const EXCLUDED_APP_CACHE_PREFIXES = ["com.apple.", "com.claudeban."];
const EXCLUDED_APP_CACHE_NAMES = new Set([
  "cloudkit",
  "geoservices",
  "familycircle",
  "wetype",
  "google",
  "microsoft edge",
  "com.microsoft.edgemac",
  "tabbit",
  "bravesoftware",
  "arc",
  "homebrew",
  "pip",
  "yarn",
  "typescript",
  "node-gyp",
  "ms-playwright",
  "com.apple.dt.xcode",
  "pnpm",
]);

/**
 * Astra Round-2 P1-2 narrowed cache whitelist.
 * High-impact developer caches (cargo git checkouts, gradle, uv, Xcode DerivedData,
 * CoreSimulator Caches) are manual-confirm `caution` rather than `safe + purge`.
 */
function getJunkSpecs(): JunkSpec[] {
  return [
    {
      categoryId: "pkg_npm",
      categoryLabel: "包管理器缓存",
      name: "npm 下载缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "npm 内容寻址下载缓存，需完整子项清单才允许直接清理",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "npm install 时自动重下载",
      resolvePaths: async (h) => [path.join(h, ".npm/_cacache")],
    },
    {
      categoryId: "pkg_yarn",
      categoryLabel: "包管理器缓存",
      name: "Yarn 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "Yarn 包下载缓存",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "yarn install 时自动重下载",
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/Yarn"),
        path.join(h, ".yarn/cache"),
      ],
    },
    {
      categoryId: "pkg_homebrew",
      categoryLabel: "包管理器缓存",
      name: "Homebrew 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "Homebrew 安装包下载缓存（建议后续配合 brew cleanup）",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "brew 安装时自动重下载",
      resolvePaths: async (h) => [path.join(h, "Library/Caches/Homebrew")],
    },
    {
      categoryId: "pkg_pip",
      categoryLabel: "包管理器缓存",
      name: "pip 下载缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "pip wheel/http 缓存",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "pip install 时自动重下载",
      resolvePaths: async (h) => [path.join(h, "Library/Caches/pip")],
    },
    {
      categoryId: "pkg_cargo_registry",
      categoryLabel: "包管理器缓存",
      name: "Cargo Registry 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "Cargo crates 下载缓存（不动 ~/.cargo/bin 与 git checkouts）",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "cargo build 时自动重下载",
      resolvePaths: async (h) => [path.join(h, ".cargo/registry/cache")],
    },
    {
      categoryId: "pkg_cargo_git_checkouts",
      categoryLabel: "包管理器缓存",
      name: "Cargo Git Checkouts",
      cleanMode: "children",
      risk: "caution",
      riskReason: "可能包含本地修改的 Git 依赖检出，需手动确认",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "cargo fetch",
      resolvePaths: async (h) => [path.join(h, ".cargo/git/checkouts")],
    },
    {
      categoryId: "pkg_uv",
      categoryLabel: "包管理器缓存",
      name: "uv 共享缓存",
      cleanMode: "children",
      risk: "caution",
      riskReason: "uv 可能通过硬链/克隆与现有虚拟环境共享依赖，需手动确认",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "uv cache clean",
      resolvePaths: async (h) => [path.join(h, ".cache/uv")],
    },
    {
      categoryId: "pkg_gradle",
      categoryLabel: "包管理器缓存",
      name: "Gradle 全局缓存",
      cleanMode: "children",
      risk: "caution",
      riskReason: "避免构建期间清理，需手动确认（不动 wrapper）",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "./gradlew build",
      resolvePaths: async (h) => [path.join(h, ".gradle/caches")],
    },
    {
      categoryId: "pkg_pnpm",
      categoryLabel: "包管理器缓存",
      name: "pnpm Store & 缓存",
      cleanMode: "children",
      risk: "caution",
      riskReason: "APFS 克隆/硬链共享存储，单独统计可能高估可释放空间",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "pnpm store prune",
      resolvePaths: async (h) => [
        path.join(h, "Library/pnpm/store"),
        path.join(h, "Library/Caches/pnpm"),
      ],
    },
    {
      categoryId: "ide_xcode_derived",
      categoryLabel: "IDE 与编译缓存",
      name: "Xcode DerivedData",
      cleanMode: "children",
      risk: "caution",
      riskReason: "避免 Xcode 构建期间清理，需手动确认",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "Xcode 重新编译自动生成",
      resolvePaths: async (h) => [path.join(h, "Library/Developer/Xcode/DerivedData")],
    },
    {
      categoryId: "ide_core_sim_cache",
      categoryLabel: "IDE 与编译缓存",
      name: "CoreSimulator 缓存",
      cleanMode: "children",
      risk: "caution",
      riskReason: "仅扫描缓存目录（不动 Devices），需手动确认",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "模拟器启动自动重建",
      resolvePaths: async (h) => [path.join(h, "Library/Developer/CoreSimulator/Caches")],
    },
    {
      categoryId: "ide_xcode_cache",
      categoryLabel: "IDE 与编译缓存",
      name: "Xcode 临时缓存",
      cleanMode: "children",
      risk: "caution",
      riskReason: "Xcode 本地临时缓存，需手动确认",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "Xcode 自动生成",
      resolvePaths: async (h) => [path.join(h, "Library/Caches/com.apple.dt.Xcode")],
    },
    {
      categoryId: "ide_ts_nodegyp",
      categoryLabel: "IDE 与编译缓存",
      name: "TypeScript / node-gyp 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "编译工具缓存",
      defaultAction: "purge",
      allowedActions: ["purge", "trash"],
      isManualOnly: false,
      reconstructHint: "编译时自动重建",
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/typescript"),
        path.join(h, "Library/Caches/node-gyp"),
      ],
    },
    {
      categoryId: "ide_playwright",
      categoryLabel: "IDE 与编译缓存",
      name: "Playwright 浏览器内核",
      cleanMode: "children",
      risk: "caution",
      riskReason: "清理后运行 E2E 测试需重新下载浏览器内核",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      reconstructHint: "npx playwright install",
      resolvePaths: async (h) => [path.join(h, "Library/Caches/ms-playwright")],
    },
    // Specific browser cache subdirs only (Astra Round-2 P1-2)
    {
      categoryId: "browser_chrome",
      categoryLabel: "浏览器缓存",
      name: "Google Chrome 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "仅扫描 Cache / Code Cache 子目录（不动书签与登录态）；运行中跳过",
      defaultAction: "trash",
      allowedActions: ["trash"],
      isManualOnly: false,
      browserProcessTokens: ["google chrome"],
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/Google/Chrome/Default/Cache"),
        path.join(h, "Library/Caches/Google/Chrome/Default/Code Cache"),
      ],
    },
    {
      categoryId: "browser_edge",
      categoryLabel: "浏览器缓存",
      name: "Microsoft Edge 缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "仅扫描 Cache / Code Cache 子目录；运行中跳过",
      defaultAction: "trash",
      allowedActions: ["trash"],
      isManualOnly: false,
      browserProcessTokens: ["microsoft edge"],
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/Microsoft Edge/Default/Cache"),
        path.join(h, "Library/Caches/Microsoft Edge/Default/Code Cache"),
      ],
    },
    {
      categoryId: "browser_tabbit",
      categoryLabel: "浏览器缓存",
      name: "Tabbit 浏览器缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "仅扫描 Cache / Code Cache 子目录；运行中跳过",
      defaultAction: "trash",
      allowedActions: ["trash"],
      isManualOnly: false,
      browserProcessTokens: ["tabbit"],
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/Tabbit/Default/Cache"),
        path.join(h, "Library/Caches/Tabbit/Default/Code Cache"),
      ],
    },
    {
      categoryId: "browser_brave",
      categoryLabel: "浏览器缓存",
      name: "Brave 浏览器缓存",
      cleanMode: "children",
      risk: "safe",
      riskReason: "仅扫描 Cache / Code Cache 子目录；运行中跳过",
      defaultAction: "trash",
      allowedActions: ["trash"],
      isManualOnly: false,
      browserProcessTokens: ["brave browser"],
      resolvePaths: async (h) => [
        path.join(h, "Library/Caches/BraveSoftware/Brave-Browser/Default/Cache"),
        path.join(h, "Library/Caches/BraveSoftware/Brave-Browser/Default/Code Cache"),
      ],
    },
    {
      categoryId: "user_logs",
      categoryLabel: "日志与第三方缓存",
      name: "用户应用日志",
      cleanMode: "children",
      risk: "caution",
      riskReason: "手动选择清理（保留排障日志按需勾选）",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      resolvePaths: async (h) => [path.join(h, "Library/Logs")],
    },
    {
      categoryId: "app_caches",
      categoryLabel: "日志与第三方缓存",
      name: "第三方软件缓存",
      cleanMode: "entry",
      risk: "caution",
      riskReason: "逐项列出非系统第三方缓存，需手动选择",
      defaultAction: null,
      allowedActions: ["trash"],
      isManualOnly: true,
      resolvePaths: async (h) => {
        const cachesDir = path.join(h, "Library/Caches");
        try {
          const entries = await fs.promises.readdir(cachesDir, { withFileTypes: true });
          const out: string[] = [];
          for (const ent of entries) {
            const lower = ent.name.toLowerCase();
            if (EXCLUDED_APP_CACHE_PREFIXES.some((p) => lower.startsWith(p))) continue;
            if (EXCLUDED_APP_CACHE_NAMES.has(lower)) continue;
            out.push(path.join(cachesDir, ent.name));
          }
          return out;
        } catch {
          return [];
        }
      },
    },
    {
      categoryId: "trash",
      categoryLabel: "废纸篓",
      name: "废纸篓",
      cleanMode: "empty-trash",
      risk: "danger",
      riskReason: "永久清空后无法恢复；必须独立操作，禁止与移入废纸篓合批",
      defaultAction: null,
      allowedActions: ["empty-trash"],
      isManualOnly: true,
      resolvePaths: async (h) => [path.join(h, ".Trash")],
    },
  ];
}

async function listProcessLines(deps: CleanerDeps, signal?: AbortSignal): Promise<{ ok: boolean; lowerText: string }> {
  if (deps.platform === "win32") return { ok: false, lowerText: "" };
  const res = await deps.exec("ps", ["-axo", "comm"], { timeoutMs: 3000, signal });
  if (res.code !== 0 || res.timedOut || res.aborted) return { ok: false, lowerText: "" };
  return { ok: true, lowerText: res.stdout.toLowerCase() };
}

function detectBrowserUsage(
  tokens: string[] | undefined,
  procSnap: { ok: boolean; lowerText: string }
): { usageState?: UsageState; usageEvidence?: UsageEvidence } {
  if (!tokens?.length) return {};
  if (!procSnap.ok) {
    return { usageState: "unknown", usageEvidence: "unverified" };
  }
  const active = tokens.some((t) => procSnap.lowerText.includes(t));
  return {
    usageState: active ? "active" : "idle",
    usageEvidence: "process_observed",
  };
}

/**
 * Captures complete descendant manifest for small purge-eligible directories (Astra Round-2 P0-2).
 * Discard the entire manifest if traversal is truncated or unreadable.
 */
export async function captureDescendantManifest(
  targetPath: string,
  maxDepth = FULL_MANIFEST_MAX_DEPTH,
  maxEntries = FULL_MANIFEST_MAX_ENTRIES,
  deadlineMs = Date.now() + 800,
  signal?: AbortSignal
): Promise<{
  entries: DescendantManifestEntry[];
  sizeBytes: number;
  hasFullDescendantManifest: boolean;
  permissionDenied: boolean;
}> {
  const manifest: DescendantManifestEntry[] = [];
  let sizeBytes = 0;
  let visited = 0;
  let truncated = false;
  let permissionDenied = false;

  async function walk(cur: string, depth: number): Promise<void> {
    if (signal?.aborted || truncated || Date.now() > deadlineMs) {
      truncated = true;
      return;
    }
    const id = await captureFileIdentity(cur);
    const real = await safeRealpath(cur);
    if (!id || !real) {
      truncated = true;
      return;
    }
    visited++;
    if (visited > maxEntries) {
      truncated = true;
      return;
    }
    if (id.kind === "symlink") {
      // Refuse blind full-manifest purge if directory contains symlinks
      truncated = true;
      return;
    }
    manifest.push({ path: cur, realPath: real, identity: id });
    if (id.kind === "file") {
      try {
        const st = await fs.promises.lstat(cur);
        sizeBytes += st.size;
      } catch {
        truncated = true;
      }
      return;
    }
    if (depth >= maxDepth) {
      truncated = true;
      return;
    }
    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch (err) {
      if (isPermissionError(err)) permissionDenied = true;
      truncated = true;
      return;
    }
    for (const ent of children) {
      if (signal?.aborted || truncated || Date.now() > deadlineMs) {
        truncated = true;
        return;
      }
      await walk(path.join(cur, ent.name), depth + 1);
    }
  }

  await walk(targetPath, 0);
  return {
    entries: !truncated && !permissionDenied ? manifest : [],
    sizeBytes,
    hasFullDescendantManifest: !truncated && !permissionDenied,
    permissionDenied,
  };
}

export async function scanJunk(
  config: CleanerConfig,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<ScopeScanResult<InternalJunkItem>> {
  const items: InternalJunkItem[] = [];
  const warnings: string[] = [];
  let scannedCount = 0;
  let skippedCount = 0;
  let timedOutCount = 0;
  let errorCount = 0;
  let permissionDeniedCount = 0;

  const homeReal = (await safeRealpath(deps.homeDir)) ?? deps.homeDir;
  const hardDenyPaths = await resolveProtectedPaths(
    deps.hardDenyPaths ?? getDefaultHardDenyPaths(deps.homeDir, deps.cwd)
  );
  const protectedPaths = await resolveProtectedPaths(config.excludePaths);
  const ignoredPaths = new Set(await resolveProtectedPaths(config.ignoredItemPaths));
  const procSnap = await listProcessLines(deps, signal);
  const nowMs = deps.nowMs();

  const tasks: Array<{ spec: JunkSpec; targetDir: string; usage: { usageState?: UsageState; usageEvidence?: UsageEvidence } }> = [];
  for (const spec of getJunkSpecs()) {
    if (signal?.aborted) break;
    const rawPaths = await spec.resolvePaths(deps.homeDir);
    const usage = detectBrowserUsage(spec.browserProcessTokens, procSnap);
    for (const targetDir of rawPaths) {
      tasks.push({ spec, targetDir, usage });
    }
  }

  await Promise.all(
    tasks.map(async ({ spec, targetDir, usage }) => {
      if (signal?.aborted) return;
      const expectedReal = path.join(homeReal, path.relative(deps.homeDir, targetDir));
      const rootId = await captureFileIdentity(targetDir);
      const realPath = await safeRealpath(targetDir);

      if (!rootId) {
        return;
      }
      if (rootId.kind === "symlink" || !realPath || realPath !== expectedReal) {
        skippedCount++;
        warnings.push(`跳过异常软链或越界缓存路径: ${targetDir}`);
        return;
      }

      const protCheck = checkBidirectionalProtection(realPath, protectedPaths, hardDenyPaths);
      const isIgnored = ignoredPaths.has(realPath) || ignoredPaths.has(path.resolve(targetDir));

      let scannedBytes = 0;
      let childCount = 0;
      let permissionDenied = false;
      let hasFullDescendantManifest = false;
      const authorizedTargets: AuthorizedTarget[] = [];

      if (spec.cleanMode === "entry") {
        const parentDir = path.dirname(targetDir);
        const parentId = await captureFileIdentity(parentDir);
        const ancestor = await captureAncestorChain(parentDir, targetDir);
        const sizeRes = await measureDirectoryBytes(targetDir, deps, signal);
        if (sizeRes.timedOut) timedOutCount++;
        if (sizeRes.error) errorCount++;
        if (sizeRes.permissionDenied) {
          permissionDeniedCount++;
          permissionDenied = true;
        }
        scannedBytes = sizeRes.sizeBytes;
        childCount = 1;
        if (parentId && ancestor.ok && !protCheck.blocked) {
          authorizedTargets.push({
            targetId: stableItemId("tgt", realPath),
            path: targetDir,
            realPath,
            allowedRootPath: parentDir,
            allowedRootIdentity: parentId,
            identity: rootId,
            ancestorChain: ancestor.chain,
            scannedBytes,
            hasFullDescendantManifest: false,
          });
        }
      } else {
        let entries: fs.Dirent[] = [];
        try {
          entries = await fs.promises.readdir(targetDir, { withFileTypes: true });
        } catch (err) {
          if (isPermissionError(err)) {
            permissionDenied = true;
            permissionDeniedCount++;
            warnings.push(`无权限读取 ${spec.name}（${targetDir}），可能需要完全磁盘访问权限`);
          } else {
            errorCount++;
          }
        }

        if (!permissionDenied) {
          childCount = entries.length;
          const wantsFullManifest = spec.defaultAction === "purge" || spec.cleanMode === "empty-trash";
          let allChildrenFull = wantsFullManifest;
          const manifestDeadline = Date.now() + 2500;
          const maxEnumerate = 500;
          const slice = entries.slice(0, maxEnumerate);
          if (entries.length > maxEnumerate) allChildrenFull = false;

          let totalChildBytes = 0;
          for (const ent of slice) {
            if (signal?.aborted) break;
            const childPath = path.join(targetDir, ent.name);
            const childId = await captureFileIdentity(childPath);
            const childReal = await safeRealpath(childPath);
            if (!childId || !childReal || childId.kind === "symlink") {
              allChildrenFull = false;
              continue;
            }
            const childAnc = await captureAncestorChain(targetDir, childPath);
            if (!childAnc.ok) {
              allChildrenFull = false;
              continue;
            }

            let childBytes = 0;
            let childFull = false;
            let descendantManifest: DescendantManifestEntry[] | undefined;
            if (childId.kind === "file") {
              try {
                const st = await fs.promises.lstat(childPath);
                childBytes = st.size;
                childFull = true;
              } catch {
                childFull = false;
              }
            } else if (wantsFullManifest) {
              const m = await captureDescendantManifest(
                childPath,
                FULL_MANIFEST_MAX_DEPTH,
                FULL_MANIFEST_MAX_ENTRIES,
                Math.min(manifestDeadline, Date.now() + 400),
                signal
              );
              childBytes = m.sizeBytes;
              childFull = m.hasFullDescendantManifest;
              if (childFull) descendantManifest = m.entries;
              if (m.permissionDenied) {
                permissionDenied = true;
                permissionDeniedCount++;
              }
            } else {
              // Fast path for non-purge Trash/manual caches: no deep manifest walk
              childFull = false;
            }
            if (!childFull) allChildrenFull = false;
            totalChildBytes += childBytes;

            authorizedTargets.push({
              targetId: stableItemId("tgt", childReal),
              path: childPath,
              realPath: childReal,
              allowedRootPath: targetDir,
              allowedRootIdentity: rootId,
              identity: childId,
              ancestorChain: childAnc.chain,
              scannedBytes: childBytes,
              hasFullDescendantManifest: childFull,
              ...(descendantManifest ? { descendantManifest } : {}),
            });
          }

          hasFullDescendantManifest = wantsFullManifest && allChildrenFull && !permissionDenied;
          if (!hasFullDescendantManifest) {
            const duRes = await measureDirectoryBytes(targetDir, deps, signal);
            if (duRes.timedOut) timedOutCount++;
            if (duRes.error) errorCount++;
            if (duRes.permissionDenied) {
              permissionDenied = true;
              permissionDeniedCount++;
            }
            scannedBytes = duRes.sizeBytes || totalChildBytes;
          } else {
            scannedBytes = totalChildBytes;
          }
        }
      }

      if (scannedBytes === 0 && !permissionDenied && spec.categoryId !== "trash") {
        return;
      }

      let risk = spec.risk;
      let riskReason = spec.riskReason;
      let defaultAction = spec.defaultAction;
      let allowedActions = [...spec.allowedActions];
      let isProtected = false;
      let protectedReason: string | undefined;

      if (protCheck.blocked) {
        isProtected = true;
        protectedReason = `${protCheck.reason}:${protCheck.matchedPath}`;
        risk = "protected";
        defaultAction = null;
        allowedActions = [];
      } else if (permissionDenied) {
        defaultAction = null;
        allowedActions = [];
        riskReason = `${riskReason}（权限不足）`;
      } else if (usage.usageState === "active") {
        defaultAction = null;
        allowedActions = [];
        riskReason = "应用正在运行，跳过缓存清理";
      } else if (usage.usageState === "unknown" && spec.browserProcessTokens?.length) {
        defaultAction = null;
        allowedActions = [];
        riskReason = "无法确认浏览器运行状态，暂禁清理";
      } else if (spec.cleanMode === "empty-trash" && !hasFullDescendantManifest) {
        allowedActions = [];
        riskReason = "废纸篓清单不完整，无法安全清空，请在访达中检查";
        warnings.push(riskReason);
      } else if (defaultAction === "purge" && !hasFullDescendantManifest) {
        defaultAction = "trash";
        allowedActions = ["trash"];
        riskReason = `${riskReason}（目录过大未建立完整后代清单，仅允许可恢复操作）`;
      }

      const itemName =
        spec.cleanMode === "entry" ? path.basename(targetDir) : spec.name;
      const itemId = stableItemId("junk", `${spec.categoryId}:${realPath}`);

      scannedCount++;
      items.push({
        id: itemId,
        scope: "junk",
        name: itemName,
        path: targetDir,
        realPath,
        allowedRootPath: spec.cleanMode === "entry" ? path.dirname(targetDir) : targetDir,
        categoryId: spec.categoryId,
        categoryLabel: spec.categoryLabel,
        cleanMode: spec.cleanMode,
        isManualOnly: spec.isManualOnly,
        scannedBytes,
        lastModifiedAt: new Date(rootId.mtimeMs).toISOString(),
        ageDays: ageDaysFromMs(rootId.mtimeMs, nowMs),
        risk,
        riskReason,
        defaultAction,
        allowedActions,
        isProtected,
        protectedReason,
        isIgnored,
        reconstructHint: spec.reconstructHint,
        usageState: usage.usageState,
        usageEvidence: usage.usageEvidence,
        childCount,
        permissionDenied,
        hasFullDescendantManifest,
        authorizedTargets,
      });
    })
  );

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
