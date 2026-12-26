import fs from "node:fs";
import path from "node:path";
import type { CleanerConfig } from "../config.js";
import {
  ageDaysFromMs,
  captureAncestorChain,
  captureFileIdentity,
  checkBidirectionalProtection,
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
  InternalLocalModelItem,
  ModelProvider,
  ModelReference,
  RiskLevel,
  ScopeScanResult,
  UsageEvidence,
  UsageState,
} from "./types.js";

const CUSTOM_CATEGORY_DIRS = new Set([
  "llm",
  "image",
  "speech",
  "video",
  "embedding",
  "loras",
  "audio",
  "tts",
]);

const CUSTOM_DOC_SKIP_EXTS = [".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".rst", ".csv"];
const CUSTOM_DOC_SKIP_NAMES = new Set(["readme", "license", "notice", "changelog", "makefile"]);

function isNonModelDocFile(name: string, kind: "directory" | "file" | "symlink"): boolean {
  if (kind !== "file") return false;
  const lower = name.toLowerCase();
  if (CUSTOM_DOC_SKIP_NAMES.has(lower)) return true;
  if (CUSTOM_DOC_SKIP_EXTS.some((ext) => lower.endsWith(ext))) return true;
  return false;
}

const RECENT_PARTIAL_MS = 24 * 3600 * 1000;

interface DiscoveredEntry {
  provider: ModelProvider;
  modelKey: string;
  modelDigest?: string;
  entryPath: string;
  allowedRootPath: string;
  isSymlink: boolean;
  linkTargetRaw?: string;
  brokenLink?: boolean;
  realPath: string;
  isPartialBlob?: boolean;
  ownUsageState: UsageState;
  ownUsageEvidence: UsageEvidence;
  ownUsageReason: string;
  overrideBytes?: number;
  forceReadOnly?: boolean;
  readOnlyReason?: string;
  forceManualCaution?: boolean;
}

function parseByteSizeLabel(valStr: string, unit: string): number {
  const num = Number(valStr);
  if (!Number.isFinite(num)) return 0;
  const u = unit.toUpperCase();
  if (u === "TB" || u === "T") return Math.round(num * 1000 * 1000 * 1000 * 1000);
  if (u === "GB" || u === "G") return Math.round(num * 1000 * 1000 * 1000);
  if (u === "MB" || u === "M") return Math.round(num * 1000 * 1000);
  if (u === "KB" || u === "K") return Math.round(num * 1000);
  return Math.round(num);
}

export function parseOllamaList(stdout: string): Array<{ name: string; digest: string; sizeBytes: number }> {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: Array<{ name: string; digest: string; sizeBytes: number }> = [];
  for (const line of lines) {
    if (/^NAME\s+/i.test(line)) continue;
    const m = line.match(/^(\S+)\s+([a-f0-9]+)\s+([\d.]+)\s*([KMGTP]?B)\s+/i);
    if (!m) continue;
    out.push({
      name: m[1],
      digest: m[2],
      sizeBytes: parseByteSizeLabel(m[3], m[4]),
    });
  }
  return out;
}

export function parseOllamaPs(stdout: string): Set<string> {
  const active = new Set<string>();
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/^NAME\s+/i.test(line)) continue;
    const first = line.split(/\s+/)[0];
    if (first) active.add(first);
  }
  return active;
}

function decodeHuggingFaceModelName(dirName: string): string {
  if (!dirName.startsWith("models--")) return dirName;
  const rest = dirName.slice("models--".length);
  const parts = rest.split("--");
  if (parts.length >= 2) {
    return `${parts[0]}/${parts.slice(1).join("--")}`;
  }
  return rest;
}

async function listChildDirsOrFiles(
  dir: string
): Promise<{ entries: fs.Dirent[]; permissionDenied: boolean; missing: boolean }> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return { entries, permissionDenied: false, missing: false };
  } catch (err) {
    if (isPermissionError(err)) {
      return { entries: [], permissionDenied: true, missing: false };
    }
    return { entries: [], permissionDenied: false, missing: true };
  }
}

export async function scanModels(
  config: CleanerConfig,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<ScopeScanResult<InternalLocalModelItem>> {
  const discovered: DiscoveredEntry[] = [];
  const warnings: string[] = [];
  let skippedCount = 0;
  let timedOutCount = 0;
  let errorCount = 0;
  let permissionDeniedCount = 0;
  const nowMs = deps.nowMs();

  // Gather live process list once
  let procOk = false;
  let procLower = "";
  if (deps.platform !== "win32") {
    const psRes = await deps.exec("ps", ["-axo", "comm"], { timeoutMs: 3000, signal });
    if (psRes.code === 0 && !psRes.timedOut && !psRes.aborted) {
      procOk = true;
      procLower = psRes.stdout.toLowerCase();
    } else {
      warnings.push("无法读取进程列表，模型运行态将保守标为 unknown");
    }
  }

  const ollamaProcRunning = procOk && procLower.includes("ollama");
  const omlxProcRunning = procOk && procLower.includes("omlx");
  const lmStudioProcRunning = procOk && (procLower.includes("lm studio") || procLower.includes("lmstudio"));
  const genericInferenceRunning =
    procOk &&
    ["llama-server", "llama-cli", "mlx_lm", "vllm", "python"].some((tok) =>
      procLower.includes(tok)
    );

  // Known provider root directories (used to determine canonicalOwnerInScope)
  const inScopeRoots: string[] = [
    ...config.modelRoots.map((r) => path.resolve(r)),
    path.join(deps.homeDir, ".ollama/models"),
    path.join(deps.homeDir, ".omlx/models"),
    path.join(deps.homeDir, ".omlx/cache"),
    path.join(deps.homeDir, ".lmstudio/models"),
    path.join(deps.homeDir, ".cache/huggingface/hub"),
    path.join(deps.homeDir, ".cache/huggingface/xet"),
    path.join(deps.homeDir, ".cache/modelscope"),
  ];
  const resolvedInScopeRoots = await resolveProtectedPaths(inScopeRoots);

  // 1. Ollama
  const ollamaModelsRoot = path.join(deps.homeDir, ".ollama/models");
  const ollamaListRes = await deps.exec("ollama", ["list"], { timeoutMs: 3000, signal });
  if (ollamaListRes.code === 0 && !ollamaListRes.timedOut && !ollamaListRes.aborted) {
    const psRes = await deps.exec("ollama", ["ps"], { timeoutMs: 3000, signal });
    const psOk = psRes.code === 0 && !psRes.timedOut && !psRes.aborted;
    const runningSet = psOk ? parseOllamaPs(psRes.stdout) : new Set<string>();
    if (!psOk) {
      warnings.push("ollama ps 执行失败或超时，Ollama 模型运行态保守标为 unknown");
    }
    const parsedModels = parseOllamaList(ollamaListRes.stdout);
    for (const m of parsedModels) {
      let usageState: UsageState = "unknown";
      let usageEvidence: UsageEvidence = "unverified";
      let usageReason = "无法确认 Ollama 运行状态";
      if (!psOk) {
        usageState = "unknown";
        usageEvidence = "unverified";
        usageReason = "ollama ps 失败，禁止自动清理";
      } else if (runningSet.has(m.name)) {
        usageState = "active";
        usageEvidence = "provider_confirmed";
        usageReason = "ollama ps 显示该模型已加载";
      } else {
        usageState = "idle";
        usageEvidence = "provider_confirmed";
        usageReason = "ollama ps 未加载该模型";
      }
      discovered.push({
        provider: "ollama",
        modelKey: m.name,
        modelDigest: m.digest,
        entryPath: path.join(ollamaModelsRoot, `ollama://${m.name}`),
        allowedRootPath: ollamaModelsRoot,
        isSymlink: false,
        realPath: `ollama://${m.name}`,
        ownUsageState: usageState,
        ownUsageEvidence: usageEvidence,
        ownUsageReason: usageReason,
        overrideBytes: m.sizeBytes,
      });
    }
  } else {
    if (ollamaListRes.timedOut) timedOutCount++;
    const manifestsDir = path.join(ollamaModelsRoot, "manifests");
    const check = await listChildDirsOrFiles(manifestsDir);
    if (!check.missing && check.entries.length > 0) {
      warnings.push("ollama CLI 不可用或超时，检测到本地 manifests 但无法确认模型状态（已设为 unknown 只读）");
      discovered.push({
        provider: "ollama",
        modelKey: "ollama-manifests (unverified)",
        entryPath: ollamaModelsRoot,
        allowedRootPath: ollamaModelsRoot,
        isSymlink: false,
        realPath: (await safeRealpath(ollamaModelsRoot)) ?? ollamaModelsRoot,
        ownUsageState: "unknown",
        ownUsageEvidence: "unverified",
        ownUsageReason: "ollama CLI 不可用，禁止直接操作共享 blobs",
        forceReadOnly: true,
        readOnlyReason: "必须通过 ollama rm 管理原生模型",
      });
    }
  }

  // Ollama *-partial-* blobs (Astra Round-2 P0-4: NEVER auto-mark as safe junk)
  const blobsDir = path.join(ollamaModelsRoot, "blobs");
  const blobScan = await listChildDirsOrFiles(blobsDir);
  if (blobScan.permissionDenied) permissionDeniedCount++;
  for (const ent of blobScan.entries) {
    if (!ent.name.includes("-partial-")) continue;
    const full = path.join(blobsDir, ent.name);
    const id = await captureFileIdentity(full);
    if (!id) continue;
    const isRecent = nowMs - id.mtimeMs < RECENT_PARTIAL_MS;
    let usageState: UsageState = "unknown";
    let usageReason = "无法确认是否正在下载";
    let usageEvidence: UsageEvidence = "unverified";
    if (ollamaProcRunning || isRecent) {
      usageState = ollamaProcRunning && isRecent ? "active" : "unknown";
      usageEvidence = "process_observed";
      usageReason = ollamaProcRunning
        ? "Ollama 正在运行，断点文件可能正在下载"
        : "断点文件 24 小时内有变动，暂禁清理";
    } else if (procOk && !ollamaProcRunning && !isRecent) {
      usageState = "idle";
      usageEvidence = "process_observed";
      usageReason = "Ollama 未运行且断点文件超过 24 小时未变动（仍需手动确认）";
    }
    discovered.push({
      provider: "ollama",
      modelKey: `partial/${ent.name}`,
      entryPath: full,
      allowedRootPath: blobsDir,
      isSymlink: id.kind === "symlink",
      realPath: (await safeRealpath(full)) ?? full,
      isPartialBlob: true,
      ownUsageState: usageState,
      ownUsageEvidence: usageEvidence,
      ownUsageReason: usageReason,
    });
  }

  // 2. oMLX
  const omlxModelsDir = path.join(deps.homeDir, ".omlx/models");
  const omlxScan = await listChildDirsOrFiles(omlxModelsDir);
  if (omlxScan.permissionDenied) permissionDeniedCount++;
  for (const ent of omlxScan.entries) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(omlxModelsDir, ent.name);
    const id = await captureFileIdentity(full);
    if (!id) continue;
    const isSymlink = id.kind === "symlink";
    const resolved = await safeRealpath(full);
    const brokenLink = isSymlink && !resolved;
    discovered.push({
      provider: "omlx",
      modelKey: ent.name,
      entryPath: full,
      allowedRootPath: omlxModelsDir,
      isSymlink,
      linkTargetRaw: id.linkTarget,
      brokenLink,
      realPath: resolved ?? full,
      ownUsageState: !procOk ? "unknown" : omlxProcRunning ? "active" : "idle",
      ownUsageEvidence: procOk ? "process_observed" : "unverified",
      ownUsageReason: !procOk
        ? "无法确认 oMLX 进程状态"
        : omlxProcRunning
        ? "oMLX 服务运行中，已挂载模型禁止清理"
        : "未检测到运行中的 oMLX 进程",
    });
  }

  const omlxCacheDir = path.join(deps.homeDir, ".omlx/cache");
  const omlxCacheId = await captureFileIdentity(omlxCacheDir);
  if (omlxCacheId && omlxCacheId.kind === "directory") {
    discovered.push({
      provider: "omlx",
      modelKey: "omlx-cache",
      entryPath: omlxCacheDir,
      allowedRootPath: path.dirname(omlxCacheDir),
      isSymlink: false,
      realPath: (await safeRealpath(omlxCacheDir)) ?? omlxCacheDir,
      ownUsageState: !procOk ? "unknown" : omlxProcRunning ? "active" : "idle",
      ownUsageEvidence: procOk ? "process_observed" : "unverified",
      ownUsageReason: omlxProcRunning ? "oMLX 服务运行中" : "未检测到运行中的 oMLX 进程（大型推理缓存，需手动确认）",
      forceManualCaution: true,
    });
  }

  // 3. LM Studio (strictly ~/.lmstudio/models ONLY)
  const lmModelsDir = path.join(deps.homeDir, ".lmstudio/models");
  const lmScan = await listChildDirsOrFiles(lmModelsDir);
  if (lmScan.permissionDenied) permissionDeniedCount++;
  let lmsRunningModels: Set<string> | null = null;
  if (lmStudioProcRunning) {
    const lmsPs = await deps.exec("lms", ["ps"], { timeoutMs: 3000, signal });
    if (lmsPs.code === 0 && !lmsPs.timedOut && !lmsPs.aborted) {
      lmsRunningModels = parseOllamaPs(lmsPs.stdout);
    }
  }
  for (const grp of lmScan.entries) {
    if (grp.name.startsWith(".") || !grp.isDirectory()) continue;
    const grpPath = path.join(lmModelsDir, grp.name);
    const subScan = await listChildDirsOrFiles(grpPath);
    if (subScan.permissionDenied) permissionDeniedCount++;
    for (const modelEnt of subScan.entries) {
      if (modelEnt.name.startsWith(".")) continue;
      const full = path.join(grpPath, modelEnt.name);
      const id = await captureFileIdentity(full);
      if (!id) continue;
      const isSymlink = id.kind === "symlink";
      const resolved = await safeRealpath(full);
      let usageState: UsageState = "unknown";
      let usageEvidence: UsageEvidence = "unverified";
      let usageReason = "无法确认 LM Studio 运行状态";
      if (procOk && !lmStudioProcRunning) {
        usageState = "idle";
        usageEvidence = "process_observed";
        usageReason = "未检测到运行中的 LM Studio 进程";
      } else if (lmStudioProcRunning && lmsRunningModels) {
        const isLoaded = Array.from(lmsRunningModels).some((n) =>
          n.toLowerCase().includes(modelEnt.name.toLowerCase())
        );
        usageState = isLoaded ? "active" : "idle";
        usageEvidence = "provider_confirmed";
        usageReason = isLoaded ? "lms ps 显示模型已加载" : "lms ps 未加载该模型";
      } else if (lmStudioProcRunning) {
        usageState = "unknown";
        usageEvidence = "process_observed";
        usageReason = "LM Studio 运行中且无法查询已加载模型列表";
      }
      discovered.push({
        provider: "lmstudio",
        modelKey: `${grp.name}/${modelEnt.name}`,
        entryPath: full,
        allowedRootPath: lmModelsDir,
        isSymlink,
        linkTargetRaw: id.linkTarget,
        brokenLink: isSymlink && !resolved,
        realPath: resolved ?? full,
        ownUsageState: usageState,
        ownUsageEvidence: usageEvidence,
        ownUsageReason: usageReason,
      });
    }
  }

  // 4. HuggingFace Hub + xet
  const hfHubDir = path.join(deps.homeDir, ".cache/huggingface/hub");
  const hfScan = await listChildDirsOrFiles(hfHubDir);
  if (hfScan.permissionDenied) permissionDeniedCount++;
  for (const ent of hfScan.entries) {
    if (!ent.name.startsWith("models--")) continue;
    const full = path.join(hfHubDir, ent.name);
    const id = await captureFileIdentity(full);
    if (!id) continue;
    const isSymlink = id.kind === "symlink";
    const resolved = await safeRealpath(full);
    discovered.push({
      provider: "huggingface",
      modelKey: decodeHuggingFaceModelName(ent.name),
      entryPath: full,
      allowedRootPath: hfHubDir,
      isSymlink,
      linkTargetRaw: id.linkTarget,
      brokenLink: isSymlink && !resolved,
      realPath: resolved ?? full,
      // Astra Round-2 P1-3: standalone HF cache cannot prove zero script references
      ownUsageState: "unknown",
      ownUsageEvidence: genericInferenceRunning ? "process_observed" : "unverified",
      ownUsageReason: genericInferenceRunning
        ? "检测到推理/Python 进程，无法确认是否引用此 HuggingFace 模型"
        : "独立缓存目录无法确认无外部脚本直接加载，保持 unknown",
    });
  }

  const hfXetDir = path.join(deps.homeDir, ".cache/huggingface/xet");
  const hfXetId = await captureFileIdentity(hfXetDir);
  if (hfXetId && hfXetId.kind === "directory") {
    discovered.push({
      provider: "huggingface",
      modelKey: "huggingface/xet-cache",
      entryPath: hfXetDir,
      allowedRootPath: path.dirname(hfXetDir),
      isSymlink: false,
      realPath: (await safeRealpath(hfXetDir)) ?? hfXetDir,
      ownUsageState: "unknown",
      ownUsageEvidence: "unverified",
      ownUsageReason: "无法确认是否被活跃 HuggingFace 任务复用",
    });
  }

  // 5. Custom modelRoots (e.g. ~/Models)
  for (const rawRoot of config.modelRoots) {
    const rootResolved = path.resolve(rawRoot);
    const rootScan = await listChildDirsOrFiles(rootResolved);
    if (rootScan.permissionDenied) permissionDeniedCount++;
    if (rootScan.missing) continue;
    for (const ent of rootScan.entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(rootResolved, ent.name);
      const id = await captureFileIdentity(full);
      if (!id) continue;
      if (isNonModelDocFile(ent.name, id.kind)) continue;
      if (id.kind === "directory" && CUSTOM_CATEGORY_DIRS.has(ent.name.toLowerCase())) {
        const subScan = await listChildDirsOrFiles(full);
        if (subScan.permissionDenied) permissionDeniedCount++;
        for (const sub of subScan.entries) {
          if (sub.name.startsWith(".")) continue;
          const subFull = path.join(full, sub.name);
          const subId = await captureFileIdentity(subFull);
          if (!subId) continue;
          if (isNonModelDocFile(sub.name, subId.kind)) continue;
          const isSymlink = subId.kind === "symlink";
          const resolved = await safeRealpath(subFull);
          discovered.push({
            provider: "custom",
            modelKey: `${ent.name}/${sub.name}`,
            entryPath: subFull,
            allowedRootPath: rootResolved,
            isSymlink,
            linkTargetRaw: subId.linkTarget,
            brokenLink: isSymlink && !resolved,
            realPath: resolved ?? subFull,
            // Astra Round-2 P1-3: without authoritative provider confirmation, keep unknown
            ownUsageState: "unknown",
            ownUsageEvidence: "unverified",
            ownUsageReason: "共享模型目录无法排除外部脚本/自定义服务直接加载",
          });
        }
      } else {
        const isSymlink = id.kind === "symlink";
        const resolved = await safeRealpath(full);
        discovered.push({
          provider: "custom",
          modelKey: ent.name,
          entryPath: full,
          allowedRootPath: rootResolved,
          isSymlink,
          linkTargetRaw: id.linkTarget,
          brokenLink: isSymlink && !resolved,
          realPath: resolved ?? full,
          ownUsageState: "unknown",
          ownUsageEvidence: "unverified",
          ownUsageReason: "共享模型目录无法排除外部脚本/自定义服务直接加载",
        });
      }
    }
  }

  // 6. ModelScope (read-only discovery per Astra decision #2)
  const msDir = path.join(deps.homeDir, ".cache/modelscope");
  const msId = await captureFileIdentity(msDir);
  if (msId && msId.kind === "directory") {
    discovered.push({
      provider: "modelscope",
      modelKey: "modelscope-cache",
      entryPath: msDir,
      allowedRootPath: path.dirname(msDir),
      isSymlink: false,
      realPath: (await safeRealpath(msDir)) ?? msDir,
      ownUsageState: "unknown",
      ownUsageEvidence: "unverified",
      ownUsageReason: "ModelScope 首版仅只读发现",
      forceReadOnly: true,
      readOnlyReason: "首版仅只读发现",
    });
  }

  // Build symlink reference map grouped by canonical realPath
  const byRealPath = new Map<string, DiscoveredEntry[]>();
  for (const d of discovered) {
    const group = byRealPath.get(d.realPath) ?? [];
    group.push(d);
    byRealPath.set(d.realPath, group);
  }

  const hardDenyPaths = await resolveProtectedPaths(
    deps.hardDenyPaths ?? getDefaultHardDenyPaths(deps.homeDir, deps.cwd)
  );
  const protectedPaths = await resolveProtectedPaths(config.excludePaths);
  const ignoredPaths = new Set(await resolveProtectedPaths(config.ignoredItemPaths));

  const items: InternalLocalModelItem[] = [];
  for (const [canonicalReal, group] of byRealPath.entries()) {
    if (signal?.aborted) break;
    const realEntry = group.find((e) => !e.isSymlink);
    const primary = realEntry ?? group[0];

    const refs: ModelReference[] = group
      .filter((e) => e.isSymlink)
      .map((e) => ({
        provider: e.provider,
        linkPath: e.entryPath,
        linkItemId: stableItemId("mod_link", `${e.provider}:${e.entryPath}`),
        usageState: e.ownUsageState,
        usageEvidence: e.ownUsageEvidence,
      }));

    // Measure size ONCE for canonical target (skip for Ollama CLI entries which carry overrideBytes)
    let canonicalBytes = primary.overrideBytes ?? 0;
    let canonicalTimedOut = false;
    let canonicalPermDenied = false;
    if (primary.overrideBytes === undefined && !primary.brokenLink && !primary.realPath.startsWith("ollama://")) {
      const sizeRes = await measureDirectoryBytes(canonicalReal, deps, signal);
      canonicalBytes = sizeRes.sizeBytes;
      if (sizeRes.timedOut) {
        timedOutCount++;
        canonicalTimedOut = true;
      }
      if (sizeRes.error) errorCount++;
      if (sizeRes.permissionDenied) {
        permissionDeniedCount++;
        canonicalPermDenied = true;
      }
    }

    const canonicalOwnerInScope =
      primary.realPath.startsWith("ollama://") ||
      resolvedInScopeRoots.some((r) => isSameOrChild(r, canonicalReal));

    for (const d of group) {
      const isPrimary = d === primary;
      const isOllamaCli = d.realPath.startsWith("ollama://");
      const itemId = d.isSymlink
        ? stableItemId("mod_link", `${d.provider}:${d.entryPath}`)
        : stableItemId("mod_real", `${d.provider}:${d.realPath}`);

      // Propagate usageState from referencing symlinks to canonical entity
      let usageState: UsageState = d.ownUsageState;
      let usageEvidence: UsageEvidence = d.ownUsageEvidence;
      let usageReason = d.ownUsageReason;
      if (!d.isSymlink && refs.length > 0) {
        if (refs.some((r) => r.usageState === "active")) {
          usageState = "active";
          usageEvidence = "provider_confirmed";
          usageReason = `被活跃引用方使用: ${refs.filter((r) => r.usageState === "active").map((r) => r.provider).join(", ")}`;
        } else if (refs.some((r) => r.usageState === "unknown")) {
          usageState = "unknown";
          usageEvidence = "reference_only";
          usageReason = "存在无法确认运行状态的引用方";
        } else if (refs.every((r) => r.usageState === "idle") && d.ownUsageState === "unknown") {
          // Still conservative: standalone ~/Models might be loaded by non-symlinked scripts
          usageState = "unknown";
          usageEvidence = "reference_only";
          usageReason = `${d.ownUsageReason}（已知软链引用方均未运行）`;
        }
      }

      const idInfo = isOllamaCli ? null : await captureFileIdentity(d.entryPath);
      const ancestor = isOllamaCli
        ? { ok: true, chain: [] }
        : await captureAncestorChain(d.allowedRootPath, d.entryPath);
      const rootId = isOllamaCli ? null : await captureFileIdentity(d.allowedRootPath);

      const protCheck = isOllamaCli
        ? { blocked: false }
        : checkBidirectionalProtection(d.realPath, protectedPaths, hardDenyPaths);
      const isIgnored =
        ignoredPaths.has(d.realPath) || ignoredPaths.has(path.resolve(d.entryPath));

      let risk: RiskLevel = "caution";
      let riskReason = usageReason;
      let defaultAction: DeleteAction | null = null;
      let allowedActions: DeleteAction[] = [];
      let isProtected = false;
      let protectedReason: string | undefined;
      let readOnlyReason = d.readOnlyReason;

      if (protCheck.blocked) {
        isProtected = true;
        protectedReason = `${protCheck.reason}:${protCheck.matchedPath}`;
        risk = "protected";
        riskReason = "命中保护/排除路径";
      } else if (d.forceReadOnly) {
        risk = "caution";
        allowedActions = [];
      } else if (!canonicalOwnerInScope && !d.isSymlink) {
        risk = "caution";
        readOnlyReason = "模型实体位于扫描范围之外，仅只读展示";
        allowedActions = [];
      } else if (d.isSymlink) {
        // Symlink entry: unlink only, never delete target entity
        risk = usageState === "active" ? "danger" : "caution";
        riskReason = d.brokenLink
          ? "已失效软链，仅移除引用（0 B）"
          : `软链引用 -> ${d.linkTargetRaw ?? d.realPath}（仅移除引用，不动实体）`;
        allowedActions = usageState === "idle" || d.brokenLink ? ["unlink"] : [];
      } else if (d.provider === "ollama" && !d.isPartialBlob && isOllamaCli) {
        risk = usageState === "active" ? "danger" : "caution";
        allowedActions = usageState === "idle" ? ["ollama-rm"] : [];
      } else if (canonicalTimedOut || canonicalPermDenied) {
        risk = "caution";
        riskReason = `${usageReason}（统计不完整或权限不足）`;
        allowedActions = [];
      } else if (usageState === "active" || usageState === "unknown") {
        risk = usageState === "active" ? "danger" : "caution";
        allowedActions = [];
      } else {
        risk = "caution";
        allowedActions = ["trash"];
        if (d.forceManualCaution) {
          defaultAction = null;
        }
      }

      if (!canonicalOwnerInScope && d.isSymlink && !d.brokenLink) {
        readOnlyReason = "目标实体位于扫描范围之外，仅允许在确认空闲后移除软链";
      }

      const mtimeMs = idInfo?.mtimeMs ?? nowMs;
      const authorizedTargets =
        !isOllamaCli && idInfo && rootId && ancestor.ok && allowedActions.length > 0
          ? [
              {
                targetId: stableItemId("tgt", d.entryPath),
                path: d.entryPath,
                realPath: d.realPath,
                allowedRootPath: d.allowedRootPath,
                allowedRootIdentity: rootId,
                identity: idInfo,
                ancestorChain: ancestor.chain,
                scannedBytes: d.isSymlink ? 0 : canonicalBytes,
                hasFullDescendantManifest: idInfo.kind !== "directory",
              },
            ]
          : [];

      items.push({
        id: itemId,
        scope: "models",
        name: d.modelKey,
        path: d.entryPath,
        realPath: d.realPath,
        allowedRootPath: d.allowedRootPath,
        provider: d.provider,
        modelKey: d.modelKey,
        modelDigest: d.modelDigest,
        isSymlink: d.isSymlink,
        linkTargetRaw: d.linkTargetRaw,
        brokenLink: d.brokenLink,
        canonicalOwnerInScope,
        referencedBy: d.isSymlink ? [] : refs,
        usageState,
        usageEvidence,
        usageReason,
        isPartialBlob: d.isPartialBlob,
        dedupPrimary: isPrimary,
        readOnlyReason,
        scannedBytes: d.isSymlink ? 0 : canonicalBytes,
        lastModifiedAt: new Date(mtimeMs).toISOString(),
        ageDays: ageDaysFromMs(mtimeMs, nowMs),
        risk,
        riskReason,
        defaultAction,
        allowedActions,
        isProtected,
        protectedReason,
        isIgnored,
        hasFullDescendantManifest: false,
        authorizedTargets,
      });
    }
  }

  items.sort((a, b) => b.scannedBytes - a.scannedBytes);
  return {
    items,
    stats: {
      scannedCount: items.length,
      skippedCount,
      timedOutCount,
      errorCount,
      permissionDeniedCount,
      warnings,
    },
  };
}

/**
 * Re-probes live model usage state & Ollama digest right before execution (Astra P0-4 & P1-3).
 */
export async function reprobeModelTarget(
  target: {
    provider: ModelProvider;
    modelKey: string;
    modelDigest?: string;
    isSymlink?: boolean;
    referencedBy?: ModelReference[];
  },
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<{ usageState: UsageState; reason: string; digestMismatch?: boolean }> {
  if (target.provider === "ollama" && !target.modelKey.startsWith("partial/")) {
    const listRes = await deps.exec("ollama", ["list"], { timeoutMs: 3000, signal });
    if (listRes.code !== 0 || listRes.timedOut || listRes.aborted) {
      return { usageState: "unknown", reason: "无法连接 Ollama 复核模型身份" };
    }
    const found = parseOllamaList(listRes.stdout).find((m) => m.name === target.modelKey);
    if (!found) {
      return { usageState: "unknown", reason: "Ollama 中已找不到该模型", digestMismatch: true };
    }
    if (target.modelDigest && found.digest !== target.modelDigest) {
      return {
        usageState: "unknown",
        reason: `同名模型 digest 已变化（扫描时 ${target.modelDigest}，当前 ${found.digest}）`,
        digestMismatch: true,
      };
    }
    const psRes = await deps.exec("ollama", ["ps"], { timeoutMs: 3000, signal });
    if (psRes.code !== 0 || psRes.timedOut || psRes.aborted) {
      return { usageState: "unknown", reason: "ollama ps 复核失败" };
    }
    if (parseOllamaPs(psRes.stdout).has(target.modelKey)) {
      return { usageState: "active", reason: "ollama ps 显示该模型正在运行中" };
    }
    return { usageState: "idle", reason: "ollama ps 复核空闲且 digest 一致" };
  }

  let procOk = false;
  let procLower = "";
  if (deps.platform !== "win32") {
    const psRes = await deps.exec("ps", ["-axo", "comm"], { timeoutMs: 3000, signal });
    if (psRes.code === 0 && !psRes.timedOut && !psRes.aborted) {
      procOk = true;
      procLower = psRes.stdout.toLowerCase();
    }
  }
  if (!procOk) {
    return { usageState: "unknown", reason: "无法读取进程列表复核运行态" };
  }

  if (target.provider === "omlx") {
    if (procLower.includes("omlx")) {
      return { usageState: "active", reason: "oMLX 服务正在运行中" };
    }
    return { usageState: "idle", reason: "未检测到运行中的 oMLX 进程" };
  }

  if (target.provider === "lmstudio") {
    const running = procLower.includes("lm studio") || procLower.includes("lmstudio");
    if (!running) {
      return { usageState: "idle", reason: "未检测到运行中的 LM Studio 进程" };
    }
    const lmsPs = await deps.exec("lms", ["ps"], { timeoutMs: 3000, signal });
    if (lmsPs.code !== 0 || lmsPs.timedOut || lmsPs.aborted) {
      return { usageState: "unknown", reason: "LM Studio 运行中且无法确认已加载模型" };
    }
    const activeSet = parseOllamaPs(lmsPs.stdout);
    const shortName = target.modelKey.split("/").pop() ?? target.modelKey;
    const isLoaded = Array.from(activeSet).some((n) =>
      n.toLowerCase().includes(shortName.toLowerCase())
    );
    return isLoaded
      ? { usageState: "active", reason: "lms ps 显示该模型已加载" }
      : { usageState: "idle", reason: "lms ps 复核未加载该模型" };
  }

  if (target.provider === "ollama" && target.modelKey.startsWith("partial/")) {
    if (procLower.includes("ollama")) {
      return { usageState: "active", reason: "Ollama 正在运行中，暂禁清理断点文件" };
    }
    return { usageState: "idle", reason: "Ollama 未运行" };
  }

  return { usageState: "unknown", reason: "独立模型目录无法排除外部脚本引用" };
}
