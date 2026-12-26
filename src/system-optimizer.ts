import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig, type AutoQuitConfig } from "./config.js";
import { collectLegacyCaches, getLegacyCacheSpecs, purgeLegacyCategory } from "./cleaner/legacy-cache.js";
import { SNAPSHOT_SCOPE_TTL_MS } from "./cleaner/snapshot-store.js";
import { getDefaultHardDenyPaths, resolveProtectedPaths } from "./cleaner/size-utils.js";

const execFileAsync = promisify(execFile);

export type MemoryPressureLevel = "normal" | "warn" | "critical";

export interface MemoryStats {
  totalBytes: number;
  usedBytes: number;
  activeBytes: number;
  wiredBytes: number;
  compressedBytes: number;
  cachedBytes: number;
  freeBytes: number;
  usedPercent: number;
  swapUsedBytes: number;
  swapTotalBytes: number;
  pressureLevel: MemoryPressureLevel;
}

export interface GroupedProcessInfo {
  name: string;
  bundleName: string;
  isGuiApp: boolean;
  isProtected: boolean;
  processCount: number;
  rssBytes: number;
  cpuPercent: number;
  uptime: string;
  pids: number[];
}

export interface SystemOverview {
  platform: string;
  timestamp: string;
  memory: MemoryStats;
  cpu: {
    loadAvg: number[];
    cores: number;
  };
  uptimeSeconds: number;
  uptimeDays: number;
  apps: GroupedProcessInfo[];
  autoQuit: AutoQuitConfig;
}

export interface CacheCategoryInfo {
  scanId?: string;
  id: string;
  label: string;
  description: string;
  sizeBytes: number;
  fileCount: number;
  paths: string[];
}

export interface CacheCleanResult {
  ok: boolean;
  freedBytes: number;
  results: Array<{
    id: string;
    label: string;
    freedBytes: number;
    removedEntries: number;
    errors: number;
  }>;
}

const PROTECTED_LOWER_NAMES = new Set([
  "claudegate",
  "devdock",
  "finder",
  "windowserver",
  "loginwindow",
  "launchd",
  "kernel_task",
  "deskflow",
  "deskflow-core",
  "wetype",
  "verge-mihomo",
  "clash-verge",
  "antigravity",
  "fseventsd",
  "mds_stores",
  "sharingd",
  "pboard",
  "useractivityd",
  "coreaudiod",
  "bluetoothd",
  "systemuiserver",
  "dock",
  "controlcenter",
]);



function parseByteUnit(valStr: string, unit: string): number {
  const num = Number(valStr);
  if (!Number.isFinite(num)) return 0;
  const u = unit.toUpperCase();
  if (u === "G" || u === "GB") return Math.round(num * 1024 * 1024 * 1024);
  if (u === "M" || u === "MB") return Math.round(num * 1024 * 1024);
  if (u === "K" || u === "KB") return Math.round(num * 1024);
  return Math.round(num);
}

/**
 * Parse macOS `vm_stat` and optional `sysctl vm.swapusage` output into Activity Monitor style metrics.
 */
export function parseVmStat(vmStatOutput: string, totalBytes: number, swapOutput = ""): MemoryStats {
  const pageMatch = vmStatOutput.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : os.arch() === "arm64" ? 16384 : 4096;

  const extractPages = (label: string): number => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = vmStatOutput.match(new RegExp(`${escaped}:\\s+(\\d+)\\.?`, "i"));
    return m ? Number(m[1]) : 0;
  };

  const freePages = extractPages("Pages free") + extractPages("Pages speculative");
  const activePages = extractPages("Pages active");
  const inactivePages = extractPages("Pages inactive");
  const wiredPages = extractPages("Pages wired down");
  const purgeablePages = extractPages("Pages purgeable");
  const compressedPages = extractPages("Pages occupied by compressor");
  const fileBackedPages = extractPages("File-backed pages");

  const activeBytes = activePages * pageSize;
  const wiredBytes = wiredPages * pageSize;
  const compressedBytes = compressedPages * pageSize;
  const cachedBytes = Math.max(fileBackedPages, inactivePages + purgeablePages) * pageSize;
  const usedBytes = Math.min(totalBytes, activeBytes + wiredBytes + compressedBytes);
  const freeBytes = Math.max(0, totalBytes - usedBytes);
  const usedPercent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0;

  let swapTotalBytes = 0;
  let swapUsedBytes = 0;
  if (swapOutput) {
    const tMatch = swapOutput.match(/total\s*=\s*([\d.]+)\s*([KMG]?B?)/i);
    const uMatch = swapOutput.match(/used\s*=\s*([\d.]+)\s*([KMG]?B?)/i);
    if (tMatch) swapTotalBytes = parseByteUnit(tMatch[1], tMatch[2]);
    if (uMatch) swapUsedBytes = parseByteUnit(uMatch[1], uMatch[2]);
  }

  const compressedRatio = totalBytes > 0 ? compressedBytes / totalBytes : 0;
  let pressureLevel: MemoryPressureLevel = "normal";
  if (usedPercent >= 88 || swapUsedBytes >= 4 * 1024 * 1024 * 1024) {
    pressureLevel = "critical";
  } else if (usedPercent >= 75 || compressedRatio >= 0.3) {
    pressureLevel = "warn";
  }

  return {
    totalBytes,
    usedBytes,
    activeBytes,
    wiredBytes,
    compressedBytes,
    cachedBytes,
    freeBytes: freeBytes || freePages * pageSize,
    usedPercent,
    swapUsedBytes,
    swapTotalBytes,
    pressureLevel,
  };
}

/**
 * Group `ps -axo pid,ppid,rss,%cpu,etime,comm` lines by `.app` bundle or executable name.
 */
export function parseGroupedProcesses(psOutput: string): GroupedProcessInfo[] {
  const groups = new Map<
    string,
    {
      name: string;
      bundleName: string;
      isGuiApp: boolean;
      rssBytes: number;
      cpuPercent: number;
      uptime: string;
      pids: number[];
    }
  >();

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^PID\s+/i.test(line)) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;

    const pid = Number(match[1]);
    const rssKb = Number(match[3]);
    const cpu = Number(match[4]);
    const uptime = match[5];
    const comm = match[6].trim();
    if (!Number.isFinite(pid) || pid <= 0) continue;

    let name: string;
    let bundleName: string;
    let isGuiApp = false;

    const appIdx = comm.indexOf(".app/");
    if (appIdx !== -1) {
      const bundlePath = comm.slice(0, appIdx + 4);
      bundleName = path.basename(bundlePath);
      name = bundleName.replace(/\.app$/i, "");
      isGuiApp = true;
    } else if (comm.endsWith(".app")) {
      bundleName = path.basename(comm);
      name = bundleName.replace(/\.app$/i, "");
      isGuiApp = true;
    } else {
      bundleName = path.basename(comm);
      name = bundleName;
    }

    const groupKey = `${isGuiApp ? "app" : "bin"}:${name.toLowerCase()}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.rssBytes += rssKb * 1024;
      existing.cpuPercent += cpu;
      existing.pids.push(pid);
    } else {
      groups.set(groupKey, {
        name,
        bundleName,
        isGuiApp,
        rssBytes: rssKb * 1024,
        cpuPercent: cpu,
        uptime,
        pids: [pid],
      });
    }
  }

  const list: GroupedProcessInfo[] = [];
  for (const g of groups.values()) {
    list.push({
      name: g.name,
      bundleName: g.bundleName,
      isGuiApp: g.isGuiApp,
      isProtected: PROTECTED_LOWER_NAMES.has(g.name.toLowerCase()),
      processCount: g.pids.length,
      rssBytes: g.rssBytes,
      cpuPercent: Math.round(g.cpuPercent * 10) / 10,
      uptime: g.uptime,
      pids: g.pids,
    });
  }

  list.sort((a, b) => b.rssBytes - a.rssBytes);
  return list;
}

export async function getSystemOverview(autoQuitConfig: AutoQuitConfig): Promise<SystemOverview> {
  const totalBytes = os.totalmem();

  if (process.platform !== "darwin") {
    const freeBytes = os.freemem();
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    return {
      platform: process.platform,
      timestamp: new Date().toISOString(),
      memory: {
        totalBytes,
        usedBytes,
        activeBytes: usedBytes,
        wiredBytes: 0,
        compressedBytes: 0,
        cachedBytes: 0,
        freeBytes,
        usedPercent,
        swapUsedBytes: 0,
        swapTotalBytes: 0,
        pressureLevel: usedPercent >= 88 ? "critical" : usedPercent >= 75 ? "warn" : "normal",
      },
      cpu: { loadAvg: os.loadavg(), cores: os.cpus().length },
      uptimeSeconds: Math.floor(os.uptime()),
      uptimeDays: Math.floor(os.uptime() / 86400),
      apps: [],
      autoQuit: autoQuitConfig,
    };
  }

  const [vmRes, swapRes, psRes] = await Promise.all([
    execFileAsync("vm_stat", [], { timeout: 3000 }).catch(() => ({ stdout: "" })),
    execFileAsync("sysctl", ["vm.swapusage"], { timeout: 3000 }).catch(() => ({ stdout: "" })),
    execFileAsync("ps", ["-axo", "pid,ppid,rss,%cpu,etime,comm"], {
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
    }).catch(() => ({ stdout: "" })),
  ]);

  const memory = parseVmStat(vmRes.stdout, totalBytes, swapRes.stdout);
  const apps = parseGroupedProcesses(psRes.stdout).slice(0, 40);
  const up = os.uptime();

  return {
    platform: process.platform,
    timestamp: new Date().toISOString(),
    memory,
    cpu: {
      loadAvg: os.loadavg().map((v) => Math.round(v * 100) / 100),
      cores: os.cpus().length,
    },
    uptimeSeconds: Math.floor(up),
    uptimeDays: Math.floor(up / 86400),
    apps,
    autoQuit: autoQuitConfig,
  };
}

export async function quitTargetApp(params: {
  name: string;
  pids?: number[];
  force?: boolean;
}): Promise<{ ok: boolean; target: string; message: string }> {
  const cleanName = String(params.name || "").trim();
  if (!cleanName) {
    return { ok: false, target: "", message: "缺少应用或进程名称" };
  }

  const lower = cleanName.replace(/\.app$/i, "").toLowerCase();
  if (PROTECTED_LOWER_NAMES.has(lower)) {
    return { ok: false, target: cleanName, message: `${cleanName} 为系统或门禁核心进程，禁止退出` };
  }

  const validPids = Array.isArray(params.pids)
    ? params.pids.filter(
        (pid) =>
          Number.isInteger(pid) &&
          pid > 1 &&
          pid !== process.pid &&
          pid !== process.ppid
      )
    : [];

  if (!validPids.length || validPids.length !== params.pids?.length || new Set(validPids).size !== validPids.length) {
    return { ok: false, target: cleanName, message: "拒绝终止系统核心或当前自身进程" };
  }

  if (process.platform !== "darwin") {
    return { ok: false, target: cleanName, message: "当前仅支持 macOS 进程管理" };
  }

  // Re-read process identities after confirmation. Never trust a stale UI snapshot.
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid,ppid,rss,%cpu,etime,comm"], {
    timeout: 4000, maxBuffer: 4 * 1024 * 1024,
  });
  const group = parseGroupedProcesses(stdout).find(g =>
    !g.isProtected && g.name.toLowerCase() === lower && validPids.every(pid => g.pids.includes(pid)));
  if (!group) return { ok: false, target: cleanName, message: "进程已变化，请刷新后重试" };

  if (group.isGuiApp && !params.force) {
    // Ask the running application by PID. Never launch an app by name or
    // escalate to SIGTERM while it may be showing a save dialog.
    const script = `ObjC.import('AppKit');
      function run(ids) {
        for (const id of ids) {
          const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(id));
          if (app && !app.isNil() && Number(app.activationPolicy) === 0 && app.terminate) return 'sent';
        }
        return 'unavailable';
      }`;
    const reply = await execFileAsync("/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, ...validPids.map(String)], { timeout: 3000 })
      .catch(() => null);
    const ok = reply?.stdout.trim() === "sent";
    return { ok, target: cleanName, message: ok ? `已请求退出 ${cleanName}` : "未能请求应用退出" };
  }

  const signal: NodeJS.Signals = params.force ? "SIGKILL" : "SIGTERM";
  let signaled = 0;
  for (const pid of validPids) {
    try {
      process.kill(pid, signal);
      signaled++;
    } catch {
      // Ignore already exited or permission denied
    }
  }

  if (signaled === 0 && validPids.length > 0) {
    return { ok: false, target: cleanName, message: `未能结束 ${cleanName}（进程可能已退出或权限不足）` };
  }
  return {
    ok: true,
    target: cleanName,
    message: params.force ? `已强制结束 ${cleanName}` : `已发送退出信号给 ${cleanName}`,
  };
}

// Compatibility for direct callers. The dashboard uses CleanerCoordinator for
// its own lock and audit history. Both entry points use the same manifest rules.
let cacheScan: Awaited<ReturnType<typeof collectLegacyCaches>> | undefined;

export async function scanSafeCaches(): Promise<CacheCategoryInfo[]> {
  cacheScan = undefined;
  cacheScan = await collectLegacyCaches(os.homedir());
  return cacheScan.categories;
}

export async function cleanSafeCaches(ids: string[]): Promise<CacheCleanResult> {
  const specs = new Map(getLegacyCacheSpecs().map(spec => [spec.id, spec]));
  const unique = [...new Set(ids)];
  for (const id of unique) {
    if (!specs.has(id)) throw new Error(`Unsupported cache category: ${id}`);
  }
  if (!unique.length || (unique.includes("trash") && unique.length > 1)) {
    throw new Error("请单独选择废纸篓或缓存分类");
  }
  const scan = cacheScan;
  cacheScan = undefined;
  const config = loadConfig().cleaner!;
  const protectedPaths = await resolveProtectedPaths([...config.excludePaths, ...config.ignoredItemPaths]);
  const hardDeny = await resolveProtectedPaths(getDefaultHardDenyPaths(os.homedir(), process.cwd()));
  const results: CacheCleanResult["results"] = [];
  for (const id of unique) {
    const snapshot = scan?.snapshots.get(id);
    const counts = snapshot && Date.now() - snapshot.capturedAtMs < SNAPSHOT_SCOPE_TTL_MS
      ? await purgeLegacyCategory(snapshot, protectedPaths, hardDeny)
      : { freedBytes: 0, removedEntries: 0, errors: 1 };
    results.push({ id, label: specs.get(id)!.label, ...counts });
  }
  return { ok: results.every(r => !r.errors), freedBytes: results.reduce((sum, r) => sum + r.freedBytes, 0), results };
}
