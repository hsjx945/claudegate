import fs from "node:fs";
import path from "node:path";
import type { CleanerConfig } from "../config.js";
import { reprobeModelTarget } from "./model-scanner.js";
import {
  captureFileIdentity,
  checkBidirectionalProtection,
  getDefaultHardDenyPaths,
  resolveProtectedPaths,
  safeRealpath,
} from "./size-utils.js";
import type {
  AuthorizedTarget,
  CleanerDeps,
  CleanJobItemResult,
  CleanPlanTarget,
  FileIdentity,
  TrashFnResult,
} from "./types.js";

const OLLAMA_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

/**
 * Fixed JXA script using Apple Foundation NSFileManager.trashItemAtURL:resultingItemURL:error:
 * Path is passed strictly via `argv[0]` — ZERO string interpolation!
 */
const NATIVE_TRASH_JXA = `
ObjC.import('Foundation');
function run(argv) {
  if (!argv || argv.length < 1) return JSON.stringify({ ok: false, errorCode: 'TRASH_FAILED', errorMessage: 'Missing path argument' });
  var targetPath = argv[0];
  var fm = $.NSFileManager.defaultManager;
  var url = $.NSURL.fileURLWithPath(targetPath);
  var outErr = Ref();
  var ok = fm.trashItemAtURLResultingItemURLError(url, null, outErr);
  if (!ok) {
    var msg = 'Trash operation failed';
    var code = 0;
    try {
      if (outErr[0] && !outErr[0].isNil()) {
        msg = ObjC.unwrap(outErr[0].localizedDescription);
        code = Number(outErr[0].code);
      }
    } catch (e) {}
    return JSON.stringify({ ok: false, errorCode: code === 513 || code === 257 ? 'TRASH_PERMISSION_DENIED' : 'TRASH_FAILED', errorMessage: msg });
  }
  return JSON.stringify({ ok: true });
}
`;

export async function trashPathNativeMacOS(
  targetPath: string,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<TrashFnResult> {
  if (deps.trashFn) {
    return deps.trashFn(targetPath, signal);
  }
  if (deps.platform !== "darwin") {
    return {
      ok: false,
      errorCode: "TRASH_UNSUPPORTED",
      errorMessage: "当前系统暂不支持原生废纸篓 API",
    };
  }
  const res = await deps.exec(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", NATIVE_TRASH_JXA, "--", targetPath],
    { timeoutMs: 30_000, signal }
  );
  if (res.aborted) {
    return { ok: false, errorCode: "CANCELED", errorMessage: "操作已取消" };
  }
  if (res.timedOut) {
    return { ok: false, errorCode: "TRASH_TIMEOUT", errorMessage: "移入废纸篓超时" };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as TrashFnResult;
    if (typeof parsed?.ok === "boolean") return parsed;
  } catch {
    // fall through
  }
  const stderr = res.stderr.trim();
  const isPerm = /not permitted|permission|denied|513|257|not authorized/i.test(stderr);
  return {
    ok: false,
    errorCode: isPerm ? "TRASH_PERMISSION_DENIED" : "TRASH_FAILED",
    errorMessage: stderr || "未能移入废纸篓（已阻止降级为永久删除）",
  };
}

export async function revealPathInFinder(
  targetPath: string,
  deps: CleanerDeps
): Promise<void> {
  if (deps.revealFn) {
    await deps.revealFn(targetPath);
    return;
  }
  if (deps.platform !== "darwin") return;
  await deps.exec("open", ["-R", "--", targetPath], { timeoutMs: 5000 });
}

function identitiesMatch(
  expected: FileIdentity,
  actual: FileIdentity,
  strictTimestamps: boolean
): { ok: boolean; reason?: string } {
  if (expected.dev !== actual.dev || expected.ino !== actual.ino) {
    return { ok: false, reason: "inode_or_device_changed" };
  }
  if (expected.kind !== actual.kind) {
    return { ok: false, reason: "file_kind_changed" };
  }
  if (expected.kind === "symlink" && expected.linkTarget !== actual.linkTarget) {
    return { ok: false, reason: "symlink_target_changed" };
  }
  if (
    strictTimestamps &&
    (expected.mtimeNs !== actual.mtimeNs || expected.ctimeNs !== actual.ctimeNs)
  ) {
    return { ok: false, reason: "file_modified_after_scan" };
  }
  return { ok: true };
}

/**
 * Full TOCTOU verification right before executing any destructive/trash action
 * (Astra P0-2 + Round-2 P0-2).
 */
export async function verifyAuthorizedTarget(
  target: AuthorizedTarget,
  protectedPaths: string[],
  hardDenyPaths: string[],
  options: { strictTimestamps?: boolean } = {}
): Promise<{ ok: boolean; errorCode?: string; errorMessage?: string }> {
  // 1. Verify allowed root identity
  const rootId = await captureFileIdentity(target.allowedRootPath);
  if (!rootId) {
    return { ok: false, errorCode: "ROOT_MISSING", errorMessage: "允许根目录已不存在" };
  }
  if (rootId.kind === "symlink") {
    return { ok: false, errorCode: "ROOT_IS_SYMLINK", errorMessage: "允许根目录变为软链，拒绝执行" };
  }
  const rootCheck = identitiesMatch(target.allowedRootIdentity, rootId, false);
  if (!rootCheck.ok) {
    return {
      ok: false,
      errorCode: "ROOT_CHANGED",
      errorMessage: `允许根目录身份已变化 (${rootCheck.reason})`,
    };
  }

  // 2. Verify every intermediate ancestor directory identity (no symlink swaps)
  for (const anc of target.ancestorChain) {
    const ancId = await captureFileIdentity(anc.path);
    if (!ancId) {
      return { ok: false, errorCode: "ANCESTOR_MISSING", errorMessage: `祖先目录不存在: ${anc.path}` };
    }
    if (ancId.kind !== "directory" || ancId.dev !== anc.dev || ancId.ino !== anc.ino) {
      return {
        ok: false,
        errorCode: "ANCESTOR_CHANGED",
        errorMessage: `祖先目录身份异常或被替换: ${anc.path}`,
      };
    }
  }

  // 3. Verify target identity
  const targetId = await captureFileIdentity(target.path);
  if (!targetId) {
    return { ok: false, errorCode: "TARGET_MISSING", errorMessage: "目标已不存在，跳过" };
  }
  const strictTs = options.strictTimestamps ?? target.identity.kind === "file";
  const idCheck = identitiesMatch(target.identity, targetId, strictTs);
  if (!idCheck.ok) {
    return {
      ok: false,
      errorCode: "CHANGED_AFTER_SCAN",
      errorMessage: `扫描后目标已变化 (${idCheck.reason})，已跳过保护`,
    };
  }

  // 4. Bidirectional protection check (non-symlinks only use realpath; symlinks check link path itself)
  if (targetId.kind === "symlink") {
    const protCheck = checkBidirectionalProtection(target.path, protectedPaths, hardDenyPaths);
    if (protCheck.blocked) {
      return {
        ok: false,
        errorCode: "PROTECTED_PATH",
        errorMessage: `命中保护路径: ${protCheck.matchedPath}`,
      };
    }
    return { ok: true };
  }

  const currentReal = await safeRealpath(target.path);
  if (!currentReal || currentReal !== target.realPath) {
    return {
      ok: false,
      errorCode: "REALPATH_CHANGED",
      errorMessage: "目标规范路径已变化，已拒绝执行",
    };
  }

  const protCheck = checkBidirectionalProtection(currentReal, protectedPaths, hardDenyPaths);
  if (protCheck.blocked) {
    return {
      ok: false,
      errorCode: "PROTECTED_PATH",
      errorMessage: `命中保护路径 (${protCheck.reason}): ${protCheck.matchedPath}`,
    };
  }

  return { ok: true };
}

/**
 * Deletes ONLY files strictly listed in the verified descendant manifest, then removes
 * empty directories bottom-up (Astra Round-2 P0-2).
 * If any unauthorized/new file exists inside any directory, `rmdir` leaves it intact!
 */
export async function purgeVerifiedDirectoryByManifest(
  target: AuthorizedTarget,
  protectedPaths: string[],
  hardDenyPaths: string[],
  signal?: AbortSignal
): Promise<{ ok: boolean; errorCode?: string; errorMessage?: string; partial?: boolean }> {
  if (!target.hasFullDescendantManifest || !target.descendantManifest?.length) {
    return {
      ok: false,
      errorCode: "MISSING_MANIFEST",
      errorMessage: "缺少完整后代授权清单，禁止递归永久删除",
    };
  }

  const files = target.descendantManifest
    .filter((e) => e.identity.kind === "file")
    .sort((a, b) => b.path.length - a.path.length);
  const dirs = target.descendantManifest
    .filter((e) => e.identity.kind === "directory")
    .sort((a, b) => b.path.length - a.path.length);

  const canceled = { ok: false, partial: true, errorCode: "CANCELED", errorMessage: "任务已取消" };
  let skippedUnauthorized = 0;

  for (const fileEntry of files) {
    if (signal?.aborted) return canceled;
    const idNow = await captureFileIdentity(fileEntry.path);
    if (!idNow) { skippedUnauthorized++; continue; }
    const check = identitiesMatch(fileEntry.identity, idNow, true);
    if (!check.ok) {
      skippedUnauthorized++;
      continue;
    }
    const real = await safeRealpath(fileEntry.path);
    if (!real || real !== fileEntry.realPath) {
      skippedUnauthorized++;
      continue;
    }
    const prot = checkBidirectionalProtection(real, protectedPaths, hardDenyPaths);
    if (prot.blocked) {
      skippedUnauthorized++;
      continue;
    }
    if (signal?.aborted) return canceled;
    try {
      await fs.promises.unlink(fileEntry.path);
    } catch {
      skippedUnauthorized++;
    }
  }

  let leftNonEmpty = 0;
  for (const dirEntry of dirs) {
    if (signal?.aborted) return canceled;
    const idNow = await captureFileIdentity(dirEntry.path);
    if (!idNow) { skippedUnauthorized++; continue; }
    const check = identitiesMatch(dirEntry.identity, idNow, false);
    if (!check.ok) {
      leftNonEmpty++;
      continue;
    }
    const real = await safeRealpath(dirEntry.path);
    if (real !== dirEntry.realPath || checkBidirectionalProtection(real, protectedPaths, hardDenyPaths).blocked) {
      leftNonEmpty++;
      continue;
    }
    let remaining: string[] = [];
    try {
      remaining = await fs.promises.readdir(dirEntry.path);
    } catch {
      leftNonEmpty++;
      continue;
    }
    if (remaining.length > 0) {
      // New/unauthorized descendant appeared after scan — leave intact!
      leftNonEmpty++;
      continue;
    }
    if (signal?.aborted) return canceled;
    try {
      await fs.promises.rmdir(dirEntry.path);
    } catch {
      leftNonEmpty++;
    }
  }

  if (leftNonEmpty > 0 || skippedUnauthorized > 0) {
    return {
      ok: false,
      partial: true,
      errorCode: "UNAUTHORIZED_DESCENDANT",
      errorMessage: `检测到扫描后新增或变更的后代对象（保留 ${leftNonEmpty} 个非空目录，跳过 ${skippedUnauthorized} 个文件）`,
    };
  }
  return { ok: true };
}

export async function executePlanTarget(
  planTarget: CleanPlanTarget,
  config: CleanerConfig,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<CleanJobItemResult> {
  const base: Omit<CleanJobItemResult, "status" | "errorCode" | "errorMessage"> = {
    itemId: planTarget.itemId,
    scope: planTarget.scope,
    name: planTarget.name,
    path: planTarget.path,
    action: planTarget.action,
    estimatedBytes: planTarget.estimatedBytes,
  };

  if (signal?.aborted) {
    return { ...base, status: "canceled", errorCode: "CANCELED", errorMessage: "任务已取消" };
  }

  // Model live re-probe right before execution (Astra P0-4 & Round-2 P1-3)
  if (planTarget.scope === "models" && planTarget.modelProvider && planTarget.modelKey) {
    const live = await reprobeModelTarget(
      {
        provider: planTarget.modelProvider,
        modelKey: planTarget.modelKey,
        modelDigest: planTarget.modelDigest,
        isSymlink: planTarget.isSymlink,
        referencedBy: planTarget.referencedBy,
      },
      deps,
      signal
    );
    if (live.digestMismatch) {
      return {
        ...base,
        status: "skipped",
        errorCode: "MODEL_DIGEST_CHANGED",
        errorMessage: live.reason,
      };
    }
    if (live.usageState !== "idle") {
      return {
        ...base,
        status: "skipped",
        errorCode: "MODEL_ACTIVE_OR_UNKNOWN",
        errorMessage: live.reason,
      };
    }
  }

  // Ollama native removal via `ollama rm` (strictly validated name)
  if (planTarget.action === "ollama-rm") {
    const modelName = planTarget.modelKey ?? "";
    if (!OLLAMA_MODEL_NAME_RE.test(modelName)) {
      return {
        ...base,
        status: "failed",
        errorCode: "INVALID_MODEL_NAME",
        errorMessage: "非法的 Ollama 模型名称",
      };
    }
    const res = await deps.exec("ollama", ["rm", modelName], { timeoutMs: 30_000, signal });
    if (res.aborted) {
      return { ...base, status: "canceled", errorCode: "CANCELED", errorMessage: "已取消" };
    }
    if (res.code !== 0) {
      return {
        ...base,
        status: "failed",
        errorCode: "OLLAMA_RM_FAILED",
        errorMessage: res.stderr.trim() || "ollama rm 执行失败",
      };
    }
    return { ...base, status: "succeeded" };
  }

  const hardDenyPaths = await resolveProtectedPaths(
    deps.hardDenyPaths ?? getDefaultHardDenyPaths(deps.homeDir, deps.cwd)
  );
  const protectedPaths = await resolveProtectedPaths([...config.excludePaths, ...config.ignoredItemPaths]);

  if (planTarget.authorizedTargets.length === 0) {
    return {
      ...base,
      status: "skipped",
      errorCode: "NO_AUTHORIZED_TARGETS",
      errorMessage: "无有效授权对象",
    };
  }

  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let lastErrCode: string | undefined;
  let lastErrMsg: string | undefined;

  for (const tgt of planTarget.authorizedTargets) {
    if (signal?.aborted) {
      return { ...base, status: "canceled", errorCode: "CANCELED", errorMessage: "任务已取消" };
    }

    const verify = await verifyAuthorizedTarget(tgt, protectedPaths, hardDenyPaths);
    if (signal?.aborted) {
      return { ...base, status: "canceled", errorCode: "CANCELED", errorMessage: "任务已取消" };
    }
    if (!verify.ok) {
      skipped++;
      lastErrCode = verify.errorCode;
      lastErrMsg = verify.errorMessage;
      continue;
    }

    if (planTarget.action === "unlink") {
      if (tgt.identity.kind !== "symlink") {
        skipped++;
        lastErrCode = "NOT_A_SYMLINK";
        lastErrMsg = "unlink 仅允许用于软链";
        continue;
      }
      try {
        await fs.promises.unlink(tgt.path);
        succeeded++;
      } catch (err) {
        failed++;
        lastErrCode = "UNLINK_FAILED";
        lastErrMsg = (err as Error).message;
      }
      continue;
    }

    if (planTarget.action === "trash") {
      const tr = await trashPathNativeMacOS(tgt.path, deps, signal);
      if (tr.ok) {
        succeeded++;
      } else {
        failed++;
        lastErrCode = tr.errorCode;
        lastErrMsg = tr.errorMessage;
      }
      continue;
    }

    if (planTarget.action === "purge" || planTarget.action === "empty-trash") {
      if (tgt.identity.kind === "file") {
        try {
          await fs.promises.unlink(tgt.path);
          succeeded++;
        } catch (err) {
          failed++;
          lastErrCode = "PURGE_FAILED";
          lastErrMsg = (err as Error).message;
        }
      } else if (tgt.identity.kind === "directory") {
        const pr = await purgeVerifiedDirectoryByManifest(tgt, protectedPaths, hardDenyPaths, signal);
        if (pr.errorCode === "CANCELED") {
          return { ...base, status: "canceled", errorCode: pr.errorCode, errorMessage: pr.errorMessage };
        }
        if (pr.ok) {
          succeeded++;
        } else {
          skipped++;
          lastErrCode = pr.errorCode;
          lastErrMsg = pr.errorMessage;
        }
      } else if (planTarget.action === "empty-trash" && tgt.identity.kind === "symlink") {
        try {
          await fs.promises.unlink(tgt.path);
          succeeded++;
        } catch (err) {
          failed++;
          lastErrCode = "EMPTY_TRASH_FAILED";
          lastErrMsg = (err as Error).message;
        }
      }
      continue;
    }
  }

  if (failed > 0 && succeeded === 0) {
    return { ...base, status: "failed", errorCode: lastErrCode, errorMessage: lastErrMsg };
  }
  if (skipped > 0 && succeeded === 0) {
    return { ...base, status: "skipped", errorCode: lastErrCode, errorMessage: lastErrMsg };
  }
  if (failed > 0 || skipped > 0) {
    return {
      ...base,
      status: "skipped",
      errorCode: lastErrCode,
      errorMessage: `部分完成（成功 ${succeeded}，跳过 ${skipped}，失败 ${failed}）：${lastErrMsg ?? ""}`,
    };
  }
  return { ...base, status: "succeeded" };
}
