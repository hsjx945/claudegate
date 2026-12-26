import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AncestorRef,
  CleanerDeps,
  CleanerExecFn,
  DiskVolumeStats,
  ExecOptions,
  ExecResult,
  FileIdentity,
} from "./types.js";

export const DEFAULT_CONCURRENCY_LIMIT = 6;
export const DEFAULT_DU_TIMEOUT_MS = 8000;
export const DEFAULT_GIT_TIMEOUT_MS = 3000;
export const DEFAULT_DF_TIMEOUT_MS = 3000;
export const FULL_MANIFEST_MAX_ENTRIES = 500;
export const FULL_MANIFEST_MAX_DEPTH = 6;

export class ConcurrencyTracker {
  private activeCount = 0;
  private peakCount = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  get active(): number {
    return this.activeCount;
  }

  get peak(): number {
    return this.peakCount;
  }

  resetPeak(): void {
    this.peakCount = this.activeCount;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.activeCount++;
    if (this.activeCount > this.peakCount) {
      this.peakCount = this.activeCount;
    }
    try {
      return await fn();
    } finally {
      this.activeCount--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export function createExecWithTracker(tracker: ConcurrencyTracker): CleanerExecFn {
  return (cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> => {
    if (opts.signal?.aborted) {
      return Promise.resolve({ stdout: "", stderr: "aborted", code: -1, aborted: true });
    }
    return tracker.run(
      () =>
        new Promise<ExecResult>((resolve) => {
          const timeoutMs = opts.timeoutMs ?? DEFAULT_DU_TIMEOUT_MS;
          const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
          const child = execFile(
            cmd,
            args,
            {
              timeout: timeoutMs,
              maxBuffer,
              env: opts.env,
              cwd: opts.cwd,
              signal: opts.signal,
            },
            (err, stdout, stderr) => {
              const outStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
              const errStr = typeof stderr === "string" ? stderr : String(stderr ?? "");
              if (!err) {
                resolve({ stdout: outStr, stderr: errStr, code: 0 });
                return;
              }
              const errAny = err as NodeJS.ErrnoException & {
                killed?: boolean;
                signal?: string;
                code?: string | number;
              };
              const aborted = Boolean(opts.signal?.aborted || errAny.name === "AbortError");
              const timedOut = !aborted && Boolean(errAny.killed || errAny.code === "ETIMEDOUT");
              const numericCode = typeof errAny.code === "number" ? errAny.code : -1;
              resolve({
                stdout: outStr,
                stderr: errStr || err.message,
                code: numericCode,
                timedOut,
                aborted,
              });
            }
          );
          child.on("error", () => {
            // Handled via execFile callback
          });
        })
    );
  };
}

export function createDefaultCleanerDeps(overrides: Partial<CleanerDeps> = {}): CleanerDeps {
  const limit = overrides.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT;
  const tracker = new ConcurrencyTracker(limit);
  const exec = overrides.exec ?? createExecWithTracker(tracker);
  return {
    platform: overrides.platform ?? process.platform,
    homeDir: path.resolve(overrides.homeDir ?? os.homedir()),
    cwd: path.resolve(overrides.cwd ?? process.cwd()),
    nowMs: overrides.nowMs ?? (() => Date.now()),
    exec,
    concurrencyLimit: limit,
    getPeakConcurrency: overrides.getPeakConcurrency ?? (() => tracker.peak),
    resetPeakConcurrency: overrides.resetPeakConcurrency ?? (() => tracker.resetPeak()),
    config: overrides.config,
    hardDenyPaths: overrides.hardDenyPaths,
    trashFn: overrides.trashFn,
    revealFn: overrides.revealFn,
  };
}

export function buildGitReadOnlyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    LC_ALL: "C",
  };
}

/**
 * Strictly read-only Git adapter (Astra Round-2 P0-1).
 * Never refreshes/writes .git/index, never triggers lazy fetches, credential prompts,
 * fsmonitor, untrackedCache, gc, external diff helpers, or pagers.
 */
export function execGitReadOnly(
  repoDir: string,
  args: string[],
  deps: CleanerDeps,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS
): Promise<ExecResult> {
  const safeArgs = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "gc.auto=0",
    "-c",
    "diff.external=",
    "-c",
    "credential.helper=",
    "-c",
    "core.pager=cat",
    "-C",
    repoDir,
    ...args,
  ];
  return deps.exec("git", safeArgs, {
    timeoutMs,
    signal,
    env: buildGitReadOnlyEnv(),
  });
}

export function stableItemId(prefix: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `${prefix}_${hash}`;
}

export function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

export async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return null;
  }
}

export async function captureFileIdentity(targetPath: string): Promise<FileIdentity | null> {
  try {
    const st = await fs.promises.lstat(targetPath, { bigint: true });
    let kind: FileIdentity["kind"] = "file";
    let linkTarget: string | undefined;
    if (st.isSymbolicLink()) {
      kind = "symlink";
      try {
        linkTarget = await fs.promises.readlink(targetPath);
      } catch {
        linkTarget = undefined;
      }
    } else if (st.isDirectory()) {
      kind = "directory";
    }
    const nsPerMs = 1_000_000n;
    return {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
      kind,
      mtimeMs: Number(st.mtimeNs / nsPerMs),
      ctimeMs: Number(st.ctimeNs / nsPerMs),
      mtimeNs: st.mtimeNs.toString(),
      ctimeNs: st.ctimeNs.toString(),
      ...(linkTarget !== undefined ? { linkTarget } : {}),
    };
  } catch {
    return null;
  }
}

export function isSameOrChild(parentPath: string, candidatePath: string): boolean {
  const p = path.resolve(parentPath);
  const c = path.resolve(candidatePath);
  if (p === c) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

export async function captureAncestorChain(
  allowedRootPath: string,
  targetPath: string
): Promise<{ ok: boolean; chain: AncestorRef[]; reason?: string }> {
  const rootResolved = path.resolve(allowedRootPath);
  const targetResolved = path.resolve(targetPath);
  if (!isSameOrChild(rootResolved, targetResolved)) {
    return { ok: false, chain: [], reason: "target_outside_allowed_root" };
  }

  const rel = path.relative(rootResolved, targetResolved);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  const ancestorParts = parts.slice(0, -1); // intermediate directories strictly below root, above target
  const chain: AncestorRef[] = [];

  let current = rootResolved;
  for (const part of ancestorParts) {
    current = path.join(current, part);
    const id = await captureFileIdentity(current);
    if (!id) {
      return { ok: false, chain, reason: `ancestor_unreadable:${current}` };
    }
    if (id.kind === "symlink") {
      return { ok: false, chain, reason: `ancestor_is_symlink:${current}` };
    }
    if (id.kind !== "directory") {
      return { ok: false, chain, reason: `ancestor_not_directory:${current}` };
    }
    chain.push({ path: current, dev: id.dev, ino: id.ino });
  }
  return { ok: true, chain };
}

export function getDefaultHardDenyPaths(homeDir: string, cwd: string): string[] {
  const resolvedHome = path.resolve(homeDir);
  return Array.from(
    new Set([
      path.parse(resolvedHome).root,
      resolvedHome,
      path.join(resolvedHome, "Library"),
      path.join(resolvedHome, "Desktop"),
      path.join(resolvedHome, "Documents"),
      path.join(resolvedHome, "Downloads"),
      path.join(resolvedHome, ".claudeban"),
      path.resolve(cwd),
      "/System",
      "/Applications",
      "/usr",
      "/bin",
      "/sbin",
      "/etc",
      "/var",
    ])
  );
}

export function checkBidirectionalProtection(
  targetRealPath: string,
  protectedPaths: string[],
  hardDenyPaths: string[]
): { blocked: boolean; reason?: string; matchedPath?: string } {
  const target = path.resolve(targetRealPath);

  for (const deny of hardDenyPaths) {
    const resolvedDeny = path.resolve(deny);
    if (target === resolvedDeny) {
      return { blocked: true, reason: "matches_hard_deny_path", matchedPath: resolvedDeny };
    }
    // Note: if target contains a hard-deny path (e.g. parent of ~/.claudeban or cwd)
    if (isSameOrChild(target, resolvedDeny)) {
      return { blocked: true, reason: "contains_hard_deny_path", matchedPath: resolvedDeny };
    }
  }

  for (const prot of protectedPaths) {
    const resolvedProt = path.resolve(prot);
    if (isSameOrChild(resolvedProt, target)) {
      return { blocked: true, reason: "inside_or_matches_protected_path", matchedPath: resolvedProt };
    }
    if (isSameOrChild(target, resolvedProt)) {
      return { blocked: true, reason: "contains_protected_path", matchedPath: resolvedProt };
    }
  }

  return { blocked: false };
}

export async function measureBoundedWalk(
  targetPath: string,
  maxDepth = FULL_MANIFEST_MAX_DEPTH,
  maxEntries = FULL_MANIFEST_MAX_ENTRIES,
  deadlineMs = Date.now() + 2500
): Promise<{
  sizeBytes: number;
  fileCount: number;
  hasFullDescendantManifest: boolean;
  permissionDenied: boolean;
}> {
  let sizeBytes = 0;
  let fileCount = 0;
  let visited = 0;
  let truncated = false;
  let permissionDenied = false;

  async function walk(cur: string, depth: number): Promise<void> {
    if (truncated || Date.now() > deadlineMs) {
      truncated = true;
      return;
    }
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(cur);
    } catch (err) {
      if (isPermissionError(err)) permissionDenied = true;
      truncated = true;
      return;
    }
    visited++;
    if (visited > maxEntries) {
      truncated = true;
      return;
    }
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) {
      sizeBytes += st.size;
      fileCount += 1;
      return;
    }
    if (depth >= maxDepth) {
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
      await walk(path.join(cur, ent.name), depth + 1);
    }
  }

  await walk(targetPath, 0);
  return {
    sizeBytes,
    fileCount,
    hasFullDescendantManifest: !truncated && !permissionDenied,
    permissionDenied,
  };
}

export async function measureDirectoryBytes(
  targetPath: string,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<{ sizeBytes: number; timedOut: boolean; error: boolean; permissionDenied: boolean }> {
  if (signal?.aborted) {
    return { sizeBytes: 0, timedOut: false, error: false, permissionDenied: false };
  }
  if (deps.platform === "win32") {
    const walk = await measureBoundedWalk(targetPath, 6, 5000, deps.nowMs() + DEFAULT_DU_TIMEOUT_MS);
    return {
      sizeBytes: walk.sizeBytes,
      timedOut: !walk.hasFullDescendantManifest && !walk.permissionDenied,
      error: false,
      permissionDenied: walk.permissionDenied,
    };
  }

  const res = await deps.exec("du", ["-sk", "--", targetPath], {
    timeoutMs: DEFAULT_DU_TIMEOUT_MS,
    signal,
  });
  if (res.aborted) {
    return { sizeBytes: 0, timedOut: false, error: false, permissionDenied: false };
  }
  if (res.timedOut) {
    return { sizeBytes: 0, timedOut: true, error: true, permissionDenied: false };
  }
  const permissionDenied = /permission denied|operation not permitted/i.test(res.stderr);
  const firstMatch = res.stdout.trim().match(/^(\d+)\s+/);
  if (!firstMatch) {
    return { sizeBytes: 0, timedOut: false, error: res.code !== 0, permissionDenied };
  }
  const kib = Number(firstMatch[1]);
  return {
    sizeBytes: Number.isFinite(kib) && kib >= 0 ? kib * 1024 : 0,
    timedOut: false,
    error: false,
    permissionDenied,
  };
}

export function parseDfOutput(stdout: string): DiskVolumeStats | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const parts = lines[lines.length - 1].split(/\s+/);
  if (parts.length < 6) return null;
  const totalKib = Number(parts[1]);
  const usedKib = Number(parts[2]);
  const availKib = Number(parts[3]);
  const mountPoint = parts.slice(5).join(" ");
  if (!Number.isFinite(totalKib) || totalKib <= 0) return null;
  const totalBytes = totalKib * 1024;
  const usedBytes = Math.max(0, usedKib * 1024);
  const availableBytes = Math.max(0, availKib * 1024);
  const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10;
  return { mountPoint, totalBytes, usedBytes, availableBytes, usedPercent };
}

export async function getVolumeStats(
  targetPath: string,
  deps: CleanerDeps,
  signal?: AbortSignal
): Promise<DiskVolumeStats> {
  if (deps.platform === "win32") {
    return { mountPoint: path.parse(targetPath).root, totalBytes: 0, usedBytes: 0, availableBytes: 0, usedPercent: 0 };
  }
  const res = await deps.exec("df", ["-kP", "--", targetPath], {
    timeoutMs: DEFAULT_DF_TIMEOUT_MS,
    signal,
  });
  const parsed = res.code === 0 ? parseDfOutput(res.stdout) : null;
  return (
    parsed ?? {
      mountPoint: "/",
      totalBytes: 0,
      usedBytes: 0,
      availableBytes: 0,
      usedPercent: 0,
    }
  );
}

export function ageDaysFromMs(mtimeMs: number, nowMs: number): number {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return 0;
  return Math.max(0, Math.floor((nowMs - mtimeMs) / 86_400_000));
}

export async function resolveProtectedPaths(
  extraPaths: string[]
): Promise<string[]> {
  const out = new Set<string>();
  for (const p of extraPaths) {
    const resolved = path.resolve(p);
    out.add(resolved);
    const real = await safeRealpath(resolved);
    if (real) out.add(real);
  }
  return Array.from(out);
}
