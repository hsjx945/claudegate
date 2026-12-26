import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type StartupGroupId =
  | "content-factory"
  | "third-party"
  | "ai-local"
  | "updater"
  | "system";

export type StartupItemKind =
  | "user-agent"
  | "login-item"
  | "app-helper"
  | "system-agent"
  | "system-daemon";

export type StartupRunMode = "daemon" | "interval" | "calendar" | "once" | "login";

export interface StartupItem {
  id: string;
  name: string;
  label: string;
  group: StartupGroupId;
  groupLabel: string;
  kind: StartupItemKind;
  scope: "user" | "system";
  enabled: boolean;
  running: boolean;
  pid: number | null;
  lastExitCode: number | null;
  rssBytes: number;
  runMode: StartupRunMode;
  scheduleText: string;
  plistPath: string | null;
  program: string;
  canToggle: boolean;
  requiresAdmin: boolean;
  isProtected: boolean;
  note: string;
}

export interface StartupGroupSummary {
  id: StartupGroupId;
  label: string;
  total: number;
  enabledCount: number;
  runningCount: number;
  errorCount: number;
  rssBytes: number;
  toggleableIds: string[];
}

export interface StartupOverview {
  platform: string;
  timestamp: string;
  summary: {
    total: number;
    enabledCount: number;
    runningCount: number;
    errorCount: number;
    totalRssBytes: number;
  };
  groups: StartupGroupSummary[];
  items: StartupItem[];
}

export interface StartupToggleResult {
  ok: boolean;
  results: Array<{
    id: string;
    name: string;
    ok: boolean;
    message: string;
  }>;
  overview: StartupOverview;
}

export type ExecFn = (
  cmd: string,
  args: string[],
  opts?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface StartupManagerDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  uid?: number;
  userAgentsDir?: string;
  disabledAgentsDir?: string;
  systemAgentsDir?: string;
  systemDaemonsDir?: string;
  disabledLoginItemsFile?: string;
  exec?: ExecFn;
}

interface DisabledLoginItemRecord {
  name: string;
  path: string;
}

const GROUP_ORDER: StartupGroupId[] = [
  "content-factory",
  "third-party",
  "ai-local",
  "system",
  "updater",
];

const GROUP_LABELS: Record<StartupGroupId, string> = {
  "content-factory": "内容工厂",
  "third-party": "第三方应用",
  "ai-local": "本地 AI 服务",
  system: "系统级服务",
  updater: "后台更新器",
};

const FRIENDLY_NAMES: Record<string, { name: string; note?: string }> = {
  "com.tiny.content-factory-workbench": { name: "Workbench 主服务" },
  "com.tiny.wechat-topic-radar": { name: "公众号选题雷达", note: "本地采集与 UI 服务" },
  "com.tiny.content-factory-shortcut-backend": { name: "快捷指令后端" },
  "com.tiny.content-factory-shortcut-worker": { name: "快捷指令 Worker" },
  "com.tiny.content-factory-workbench-remote-gateway": { name: "Workbench 远程网关" },
  "com.tiny.content-factory-workbench-remote-tunnel": { name: "Cloudflare 远程隧道" },
  "com.tiny.content-factory-workbench-vps-tunnel": { name: "VPS SSH 隧道" },
  "com.tiny.content-factory-workbench-vps-gui-tunnel": { name: "VPS GUI 隧道" },
  "com.tiny.content-factory-script-library-mvp": { name: "脚本库 MVP" },
  "com.tiny.content-factory.wechat-material-library": { name: "公众号素材库" },
  "com.tiny.content-factory-product-leading": { name: "选品定时任务" },
  "com.tiny.content-factory.wechat-mp-feedback": { name: "公众号反馈复盘" },
  "com.tiny.cf-watchdog": { name: "内容工厂看门狗" },
  "com.tiny.cf-backup": { name: "内容工厂定时备份" },
  "io.github.clash-verge-rev.clash-verge-rev": {
    name: "Clash Verge",
    note: "代理主程序",
  },
  "io.github.clash-verge-rev.clash-verge-rev.service": {
    name: "Clash Verge 系统服务",
    note: "TUN 核心提权服务",
  },
  "com.claudeban.claudegate": { name: "DevDock", note: "当前控制台" },
  "homebrew.mxcl.ollama": { name: "Ollama", note: "本地大模型服务" },
  "com.omlx.server": { name: "oMLX Server", note: "本地 MLX 推理服务" },
  "ai.quicktui": { name: "QuickTUI" },
  "com.local.deskflow-kvm": { name: "Deskflow KVM", note: "跨机键鼠共享" },
  "com.logi.ghub": { name: "Logitech G HUB" },
  "com.logi.ghub.updater": { name: "Logitech G HUB 更新服务" },
  "com.netease.uuremote.agent": { name: "UU远程" },
  "com.netease.uuremote.daemon": { name: "UU远程 系统服务" },
  "com.epicgames.launcher": { name: "Epic Games Launcher" },
  "com.valvesoftware.steamclean": { name: "Steam 清理器" },
  "淘宝桌面版": { name: "淘宝桌面版" },
  "com.openai.chat-helper": { name: "ChatGPT 后台助手", note: "App 内嵌助手" },
  "io.tailscale.ipn.macsys.login-item-helper": {
    name: "Tailscale 登录助手",
    note: "App 内嵌助手",
  },
  "com.foamzou.bytetally.watchdog": {
    name: "Bytetally 守护进程",
    note: "App 内嵌助手",
  },
};

const PROTECTED_LABELS = new Set([
  "com.claudeban.claudegate",
  "io.github.clash-verge-rev.clash-verge-rev",
  "io.github.clash-verge-rev.clash-verge-rev.service",
]);

function defaultExec(
  cmd: string,
  args: string[],
  opts?: { timeout?: number; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(cmd, args, {
    timeout: opts?.timeout ?? 4000,
    maxBuffer: opts?.maxBuffer ?? 4 * 1024 * 1024,
  }) as Promise<{ stdout: string; stderr: string }>;
}

function resolvePaths(deps?: StartupManagerDeps) {
  const homeDir = deps?.homeDir ?? os.homedir();
  const uid = deps?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  return {
    platform: deps?.platform ?? process.platform,
    homeDir,
    uid,
    userAgentsDir: deps?.userAgentsDir ?? path.join(homeDir, "Library", "LaunchAgents"),
    disabledAgentsDir:
      deps?.disabledAgentsDir ?? path.join(homeDir, "Library", "LaunchAgents.disabled"),
    systemAgentsDir: deps?.systemAgentsDir ?? "/Library/LaunchAgents",
    systemDaemonsDir: deps?.systemDaemonsDir ?? "/Library/LaunchDaemons",
    disabledLoginItemsFile:
      deps?.disabledLoginItemsFile ??
      path.join(homeDir, ".config", "claudegate", "disabled-login-items.json"),
    exec: deps?.exec ?? defaultExec,
  };
}

export function parseLaunchctlList(
  stdout: string
): Map<string, { pid: number | null; lastExitCode: number | null }> {
  const result = new Map<string, { pid: number | null; lastExitCode: number | null }>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("PID\t") || /^PID\s+Status\s+Label/i.test(line)) continue;
    const parts = line.split(/\t+/);
    if (parts.length < 3) continue;
    const pidRaw = parts[0].trim();
    const statusRaw = parts[1].trim();
    const label = parts.slice(2).join("\t").trim();
    if (!label) continue;
    const pid = /^\d+$/.test(pidRaw) ? Number(pidRaw) : null;
    const lastExitCode = /^-?\d+$/.test(statusRaw) ? Number(statusRaw) : null;
    result.set(label, { pid, lastExitCode });
  }
  return result;
}

export function parseLaunchctlDisabled(stdout: string): Map<string, boolean> {
  const result = new Map<string, boolean>();
  const re = /"([^"]+)"\s*=>\s*(enabled|disabled)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stdout)) !== null) {
    result.set(match[1], match[2].toLowerCase() === "disabled");
  }
  return result;
}

export function computeProcessTreeRss(psOutput: string): Map<number, number> {
  const ownRssBytes = new Map<number, number>();
  const children = new Map<number, number[]>();

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^PID\s+/i.test(line)) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const rssKb = Number(m[3]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    ownRssBytes.set(pid, rssKb * 1024);
    if (Number.isInteger(ppid) && ppid > 0 && ppid !== pid) {
      let arr = children.get(ppid);
      if (!arr) {
        arr = [];
        children.set(ppid, arr);
      }
      arr.push(pid);
    }
  }

  const totalCache = new Map<number, number>();
  const visiting = new Set<number>();

  const sumTree = (pid: number): number => {
    const cached = totalCache.get(pid);
    if (cached !== undefined) return cached;
    if (visiting.has(pid)) return 0;
    visiting.add(pid);
    let total = ownRssBytes.get(pid) ?? 0;
    const kids = children.get(pid);
    if (kids) {
      for (const kid of kids) {
        total += sumTree(kid);
      }
    }
    visiting.delete(pid);
    totalCache.set(pid, total);
    return total;
  };

  for (const pid of ownRssBytes.keys()) {
    sumTree(pid);
  }
  return totalCache;
}

export function classifyStartupItem(
  label: string,
  program: string,
  kind: StartupItemKind
): { group: StartupGroupId; groupLabel: string; name: string; note: string; isProtected: boolean } {
  const lower = `${label} ${program}`.toLowerCase();
  let group: StartupGroupId;

  if (label.startsWith("com.tiny.")) {
    group = "content-factory";
  } else if (
    label === "homebrew.mxcl.ollama" ||
    label === "com.omlx.server" ||
    /\b(ollama|omlx)\b/.test(lower)
  ) {
    group = "ai-local";
  } else if (/(updater|keystone|softwareupdate)/i.test(label)) {
    group = "updater";
  } else if (kind === "system-agent" || kind === "system-daemon") {
    group = "system";
  } else {
    group = "third-party";
  }

  const friendly = FRIENDLY_NAMES[label];
  let name = friendly?.name ?? label;
  if (!friendly) {
    const base = program ? path.basename(program) : "";
    if (base && !/^(sh|zsh|bash|python3?|node|open)$/i.test(base) && label.includes(".")) {
      name = base.replace(/\.(app|sh|py|mjs|js)$/i, "");
    } else if (kind === "login-item") {
      name = label;
    }
  }

  const note =
    friendly?.note ??
    (kind === "login-item"
      ? "系统登录项"
      : kind === "app-helper"
      ? "App 内嵌助手"
      : kind === "system-daemon"
      ? "系统级守护进程"
      : kind === "system-agent"
      ? "系统级代理"
      : "");

  return {
    group,
    groupLabel: GROUP_LABELS[group],
    name,
    note,
    isProtected: PROTECTED_LABELS.has(label),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatCalendarInterval(cal: unknown): string {
  if (!cal || typeof cal !== "object") return "定时任务";
  if (Array.isArray(cal)) {
    return cal.length > 1 ? `定时任务 (${cal.length} 个时段)` : formatCalendarInterval(cal[0]);
  }
  const obj = cal as Record<string, unknown>;
  const hour = typeof obj.Hour === "number" ? obj.Hour : null;
  const minute = typeof obj.Minute === "number" ? obj.Minute : 0;
  const weekday = typeof obj.Weekday === "number" ? obj.Weekday : null;
  const day = typeof obj.Day === "number" ? obj.Day : null;
  if (hour !== null) {
    const hm = `${pad2(hour)}:${pad2(minute)}`;
    if (day !== null) return `每月 ${day} 日 ${hm}`;
    if (weekday !== null) {
      const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
      return `每${days[weekday] ?? weekday} ${hm}`;
    }
    return `每天 ${hm}`;
  }
  if (typeof obj.Minute === "number") {
    return `每小时 :${pad2(obj.Minute)}`;
  }
  return "定时任务";
}

export function formatSchedule(plistObj: Record<string, unknown>): {
  runMode: StartupRunMode;
  scheduleText: string;
} {
  const keepAlive = plistObj.KeepAlive;
  if (keepAlive === true || (keepAlive && typeof keepAlive === "object")) {
    return { runMode: "daemon", scheduleText: "常驻运行" };
  }
  const interval = plistObj.StartInterval;
  if (typeof interval === "number" && interval > 0) {
    const text =
      interval >= 3600
        ? `每 ${Math.round(interval / 3600)} 小时`
        : interval >= 60
        ? `每 ${Math.round(interval / 60)} 分钟`
        : `每 ${interval} 秒`;
    return { runMode: "interval", scheduleText: text };
  }
  if (plistObj.StartCalendarInterval !== undefined) {
    return {
      runMode: "calendar",
      scheduleText: formatCalendarInterval(plistObj.StartCalendarInterval),
    };
  }
  return {
    runMode: "once",
    scheduleText: plistObj.RunAtLoad ? "开机运行一次" : "按需触发",
  };
}

function readDisabledLoginItems(filePath: string, strict = false): DisabledLoginItemRecord[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error();
    const valid = parsed.filter(
      (r): r is DisabledLoginItemRecord =>
        Boolean(r) && typeof r.name === "string" && typeof r.path === "string"
    );
    if (strict && valid.length !== parsed.length) throw new Error();
    return valid;
  } catch {
    if (strict) throw new Error("登录项备份无法读取，已停止操作");
    return [];
  }
}

function writeDisabledLoginItems(filePath: string, items: DisabledLoginItemRecord[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function listPlistFiles(dir: string): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".plist"))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

async function readPlistJson(
  filePath: string,
  exec: ExecFn
): Promise<Record<string, unknown> | null> {
  try {
    const { stdout } = await exec("plutil", ["-convert", "json", "-o", "-", filePath], {
      timeout: 3000,
    });
    const parsed = JSON.parse(stdout);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseLoginItemsOutput(stdout: string): Array<{ name: string; path: string }> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const items: Array<{ name: string; path: string }> = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const idx = line.indexOf("\t");
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim();
    const itemPath = line.slice(idx + 1).trim();
    if (name && itemPath) {
      items.push({ name, path: itemPath });
    }
  }
  return items;
}

function extractProgram(plistObj: Record<string, unknown>): string {
  if (typeof plistObj.Program === "string" && plistObj.Program) return plistObj.Program;
  if (Array.isArray(plistObj.ProgramArguments) && plistObj.ProgramArguments.length > 0) {
    return plistObj.ProgramArguments.filter((x) => typeof x === "string").join(" ");
  }
  return "";
}

function extractProgramBinary(plistObj: Record<string, unknown>): string {
  if (typeof plistObj.Program === "string" && plistObj.Program) return plistObj.Program;
  if (Array.isArray(plistObj.ProgramArguments) && typeof plistObj.ProgramArguments[0] === "string") {
    return plistObj.ProgramArguments[0];
  }
  return "";
}

export async function listStartupItems(deps?: StartupManagerDeps): Promise<StartupOverview> {
  const ctx = resolvePaths(deps);
  if (ctx.platform !== "darwin") {
    return {
      platform: ctx.platform,
      timestamp: new Date().toISOString(),
      summary: { total: 0, enabledCount: 0, runningCount: 0, errorCount: 0, totalRssBytes: 0 },
      groups: [],
      items: [],
    };
  }

  const loginItemScript = [
    'tell application "System Events"',
    '  set out to ""',
    "  repeat with itm in (every login item)",
    '    set out to out & (name of itm) & tab & (path of itm) & linefeed',
    "  end repeat",
    "  return out",
    "end tell",
  ].join("\n");

  const [lcRes, disabledRes, psRes, loginRes] = await Promise.all([
    ctx.exec("launchctl", ["list"], { timeout: 3000 }).catch(() => ({ stdout: "", stderr: "" })),
    ctx
      .exec("launchctl", ["print-disabled", `gui/${ctx.uid}`], { timeout: 3000 })
      .catch(() => ({ stdout: "", stderr: "" })),
    ctx
      .exec("ps", ["-axo", "pid,ppid,rss"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 })
      .catch(() => ({ stdout: "", stderr: "" })),
    ctx
      .exec("osascript", ["-e", loginItemScript], { timeout: 2500 })
      .catch(() => ({ stdout: "", stderr: "" })),
  ]);

  const lcMap = parseLaunchctlList(lcRes.stdout);
  const disabledMap = parseLaunchctlDisabled(disabledRes.stdout);
  const rssMap = computeProcessTreeRss(psRes.stdout);
  const activeLoginItems = parseLoginItemsOutput(loginRes.stdout);

  const items: StartupItem[] = [];
  const seenUserLabels = new Set<string>();
  const seenSystemLabels = new Set<string>();

  const loadPlistDir = async (
    dir: string,
    kind: StartupItemKind,
    scope: "user" | "system",
    isDisabledDir: boolean
  ) => {
    const files = listPlistFiles(dir);
    const parsedList = await Promise.all(
      files.map(async (filePath) => ({
        filePath,
        data: await readPlistJson(filePath, ctx.exec),
      }))
    );

    for (const { filePath, data } of parsedList) {
      if (!data) continue;
      const label =
        typeof data.Label === "string" && data.Label.trim()
          ? data.Label.trim()
          : path.basename(filePath, ".plist");

      if (scope === "user") {
        if (isDisabledDir && seenUserLabels.has(label)) continue;
        seenUserLabels.add(label);
      } else {
        if (seenSystemLabels.has(label)) continue;
        seenSystemLabels.add(label);
      }

      const lc = lcMap.get(label);
      const pid = lc?.pid ?? null;
      const lastExitCode = lc?.lastExitCode ?? null;
      const running = pid !== null;
      const enabled = isDisabledDir
        ? false
        : disabledMap.has(label)
        ? !disabledMap.get(label)
        : data.Disabled !== true;

      const programFull = extractProgram(data);
      const programBin = extractProgramBinary(data);
      const cls = classifyStartupItem(label, programBin, kind);
      const sched = formatSchedule(data);
      const rssBytes = pid !== null ? rssMap.get(pid) ?? 0 : 0;

      const notes: string[] = [];
      if (cls.note) notes.push(cls.note);
      if (enabled && lastExitCode !== null && lastExitCode !== 0) {
        notes.push(running ? `上次退出码 ${lastExitCode}` : `最近退出码 ${lastExitCode}`);
      }

      items.push({
        id: `${kind}:${label}`,
        name: cls.name,
        label,
        group: cls.group,
        groupLabel: cls.groupLabel,
        kind,
        scope,
        enabled,
        running,
        pid,
        lastExitCode,
        rssBytes,
        runMode: sched.runMode,
        scheduleText: sched.scheduleText,
        plistPath: filePath,
        program: programFull,
        canToggle: scope === "user",
        requiresAdmin: scope === "system",
        isProtected: cls.isProtected,
        note: notes.join(" · "),
      });
    }
  };

  await loadPlistDir(ctx.userAgentsDir, "user-agent", "user", false);
  await loadPlistDir(ctx.disabledAgentsDir, "user-agent", "user", true);
  await loadPlistDir(ctx.systemAgentsDir, "system-agent", "system", false);
  await loadPlistDir(ctx.systemDaemonsDir, "system-daemon", "system", false);

  // Merge third-party app-helpers present in launchctl list (not backed by a scanned plist)
  for (const [label, lc] of lcMap.entries()) {
    if (
      label.startsWith("com.apple.") ||
      label.startsWith("application.") ||
      label.startsWith("UIKitApplication:") ||
      label.startsWith("system/") ||
      seenUserLabels.has(label) ||
      seenSystemLabels.has(label)
    ) {
      continue;
    }
    // Skip anonymous numeric or hash helpers without a reverse-domain prefix unless known
    if (!FRIENDLY_NAMES[label] && !/(helper|watchdog|agent|daemon|launcher)/i.test(label)) {
      continue;
    }
    const enabled = disabledMap.has(label) ? !disabledMap.get(label) : true;
    const running = lc.pid !== null;
    const rssBytes = lc.pid !== null ? rssMap.get(lc.pid) ?? 0 : 0;
    const cls = classifyStartupItem(label, "", "app-helper");
    const notes: string[] = [];
    if (cls.note) notes.push(cls.note);
    if (enabled && lc.lastExitCode !== null && lc.lastExitCode !== 0) {
      notes.push(running ? `上次退出码 ${lc.lastExitCode}` : `最近退出码 ${lc.lastExitCode}`);
    }

    items.push({
      id: `app-helper:${label}`,
      name: cls.name,
      label,
      group: cls.group,
      groupLabel: cls.groupLabel,
      kind: "app-helper",
      scope: "user",
      enabled,
      running,
      pid: lc.pid,
      lastExitCode: lc.lastExitCode,
      rssBytes,
      runMode: "login",
      scheduleText: "随应用/登录",
      plistPath: null,
      program: "",
      canToggle: true,
      requiresAdmin: false,
      isProtected: cls.isProtected,
      note: notes.join(" · "),
    });
  }

  // Merge disabled app-helpers recorded in launchctl print-disabled if no longer loaded
  for (const [label, isDis] of disabledMap.entries()) {
    if (
      !isDis ||
      seenUserLabels.has(label) ||
      seenSystemLabels.has(label) ||
      lcMap.has(label) ||
      label.startsWith("com.apple.") ||
      label.startsWith("application.")
    ) {
      continue;
    }
    if (!FRIENDLY_NAMES[label] && !/(helper|watchdog)/i.test(label)) continue;
    const cls = classifyStartupItem(label, "", "app-helper");
    items.push({
      id: `app-helper:${label}`,
      name: cls.name,
      label,
      group: cls.group,
      groupLabel: cls.groupLabel,
      kind: "app-helper",
      scope: "user",
      enabled: false,
      running: false,
      pid: null,
      lastExitCode: null,
      rssBytes: 0,
      runMode: "login",
      scheduleText: "随应用/登录",
      plistPath: null,
      program: "",
      canToggle: true,
      requiresAdmin: false,
      isProtected: cls.isProtected,
      note: cls.note,
    });
  }

  // Merge Login Items (active + disabled backup list)
  const seenLoginNames = new Set<string>();
  for (const li of activeLoginItems) {
    seenLoginNames.add(li.name.toLowerCase());
    const cls = classifyStartupItem(li.name, li.path, "login-item");
    items.push({
      id: `login-item:${li.name}`,
      name: cls.name,
      label: li.name,
      group: cls.group,
      groupLabel: cls.groupLabel,
      kind: "login-item",
      scope: "user",
      enabled: true,
      running: false,
      pid: null,
      lastExitCode: null,
      rssBytes: 0,
      runMode: "login",
      scheduleText: "登录时打开",
      plistPath: null,
      program: li.path,
      canToggle: true,
      requiresAdmin: false,
      isProtected: cls.isProtected,
      note: cls.note,
    });
  }

  for (const dis of readDisabledLoginItems(ctx.disabledLoginItemsFile)) {
    if (seenLoginNames.has(dis.name.toLowerCase())) continue;
    seenLoginNames.add(dis.name.toLowerCase());
    const cls = classifyStartupItem(dis.name, dis.path, "login-item");
    items.push({
      id: `login-item:${dis.name}`,
      name: cls.name,
      label: dis.name,
      group: cls.group,
      groupLabel: cls.groupLabel,
      kind: "login-item",
      scope: "user",
      enabled: false,
      running: false,
      pid: null,
      lastExitCode: null,
      rssBytes: 0,
      runMode: "login",
      scheduleText: "登录时打开",
      plistPath: null,
      program: dis.path,
      canToggle: true,
      requiresAdmin: false,
      isProtected: cls.isProtected,
      note: cls.note ? `${cls.note} · 已停用` : "已停用",
    });
  }

  const groupIndex = new Map(GROUP_ORDER.map((g, i) => [g, i]));
  items.sort((a, b) => {
    const ga = groupIndex.get(a.group) ?? 99;
    const gb = groupIndex.get(b.group) ?? 99;
    if (ga !== gb) return ga - gb;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aErr = a.enabled && !a.running && a.lastExitCode !== null && a.lastExitCode !== 0;
    const bErr = b.enabled && !b.running && b.lastExitCode !== null && b.lastExitCode !== 0;
    if (aErr !== bErr) return aErr ? -1 : 1;
    if (a.rssBytes !== b.rssBytes) return b.rssBytes - a.rssBytes;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  const groups: StartupGroupSummary[] = GROUP_ORDER.map((gid) => {
    const list = items.filter((it) => it.group === gid);
    return {
      id: gid,
      label: GROUP_LABELS[gid],
      total: list.length,
      enabledCount: list.filter((it) => it.enabled).length,
      runningCount: list.filter((it) => it.running).length,
      errorCount: list.filter(
        (it) => it.enabled && !it.running && it.lastExitCode !== null && it.lastExitCode !== 0
      ).length,
      rssBytes: list.reduce((sum, it) => sum + it.rssBytes, 0),
      toggleableIds: list.filter((it) => it.canToggle && !it.isProtected).map((it) => it.id),
    };
  }).filter((g) => g.total > 0);

  return {
    platform: ctx.platform,
    timestamp: new Date().toISOString(),
    summary: {
      total: items.length,
      enabledCount: items.filter((it) => it.enabled).length,
      runningCount: items.filter((it) => it.running).length,
      errorCount: items.filter(
        (it) => it.enabled && !it.running && it.lastExitCode !== null && it.lastExitCode !== 0
      ).length,
      totalRssBytes: items.reduce((sum, it) => sum + it.rssBytes, 0),
    },
    groups,
    items,
  };
}

function assertSafeUserPlistPath(
  plistPath: string,
  userAgentsDir: string,
  disabledAgentsDir: string
): { dir: string; base: string; resolved: string } {
  const base = path.basename(plistPath);
  if (!base.endsWith(".plist") || base.includes("/") || base.includes("..")) {
    throw new Error("非法的 plist 文件名");
  }
  const resolved = path.resolve(plistPath);
  const parent = path.dirname(resolved);
  const allowedUser = path.resolve(userAgentsDir);
  const allowedDisabled = path.resolve(disabledAgentsDir);
  if (parent !== allowedUser && parent !== allowedDisabled) {
    throw new Error("仅允许管理用户级 LaunchAgents 目录");
  }
  return { dir: parent, base, resolved };
}

// Both directories are on the user volume. A hard link preserves metadata
// and fails if another process creates the destination, unlike rename().
function movePlist(source: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.linkSync(source, destination);
  fs.unlinkSync(source);
}

let startupQueue = Promise.resolve();

export function toggleStartupItems(
  req: { ids: string[]; enable: boolean },
  deps?: StartupManagerDeps
): Promise<StartupToggleResult> {
  const result = startupQueue.then(() => applyStartupToggle(req, deps));
  startupQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function applyStartupToggle(
  req: { ids: string[]; enable: boolean },
  deps?: StartupManagerDeps
): Promise<StartupToggleResult> {
  const ctx = resolvePaths(deps);
  const current = await listStartupItems(deps);
  const byId = new Map(current.items.map((it) => [it.id, it]));
  const results: StartupToggleResult["results"] = [];
  const uniqueIds = [...new Set(req.ids)];

  for (const id of uniqueIds) {
    const item = byId.get(id);
    if (!item) {
      results.push({ id, name: id, ok: false, message: "未找到对应启动项" });
      continue;
    }
    if (item.requiresAdmin || !item.canToggle) {
      results.push({
        id,
        name: item.name,
        ok: false,
        message: "系统级服务需管理员权限，请在系统设置中管理",
      });
      continue;
    }

    if (item.enabled === req.enable) {
      results.push({ id, name: item.name, ok: true, message: "已处于目标状态" });
      continue;
    }

    try {
      if (item.kind === "user-agent") {
        if (!item.plistPath) throw new Error("缺少 plist 路径");
        const safe = assertSafeUserPlistPath(
          item.plistPath,
          ctx.userAgentsDir,
          ctx.disabledAgentsDir
        );
        const activePath = path.join(path.resolve(ctx.userAgentsDir), safe.base);
        const disabledPath = path.join(path.resolve(ctx.disabledAgentsDir), safe.base);

        const domain = `gui/${ctx.uid}`;
        const service = `${domain}/${item.label}`;
        if (fs.lstatSync(activePath, { throwIfNoEntry: false }) &&
            fs.lstatSync(disabledPath, { throwIfNoEntry: false })) {
          throw new Error("启用目录和备份目录存在同名 plist，已保留两份文件");
        }
        if (!req.enable) {
          await ctx.exec("launchctl", ["disable", service]);
          try {
            if (item.running || item.lastExitCode !== null) {
              await ctx.exec("launchctl", ["bootout", domain, activePath]);
            }
            movePlist(activePath, disabledPath);
          } catch (error) {
            await ctx.exec("launchctl", ["enable", service]);
            throw error;
          }
          results.push({ id, name: item.name, ok: true, message: "已停用并移至备份目录" });
        } else {
          const backedUp = safe.resolved === disabledPath;
          if (backedUp) movePlist(disabledPath, activePath);
          let enabled = false;
          try {
            await ctx.exec("launchctl", ["enable", service]);
            enabled = true;
            if (!item.running) await ctx.exec("launchctl", ["bootstrap", domain, activePath]);
          } catch (error) {
            try {
              if (enabled) await ctx.exec("launchctl", ["disable", service]);
            } finally {
              if (backedUp) movePlist(activePath, disabledPath);
            }
            throw error;
          }
          results.push({ id, name: item.name, ok: true, message: "已启用并加载" });
        }
      } else if (item.kind === "login-item") {
        const disabledList = readDisabledLoginItems(ctx.disabledLoginItemsFile, true);
        if (!req.enable) {
          if (!item.program) throw new Error("缺少可恢复的登录项路径");
          const others = disabledList.filter(r => r.name.toLowerCase() !== item.label.toLowerCase());
          writeDisabledLoginItems(ctx.disabledLoginItemsFile, [...others, { name: item.label, path: item.program }]);
          await ctx.exec("osascript", [
            "-e",
            "on run argv",
            "-e",
            'tell application "System Events" to delete login item (item 1 of argv)',
            "-e",
            "end run",
            "--",
            item.label,
          ]);
          results.push({ id, name: item.name, ok: true, message: "已从登录项移除" });
        } else {
          const saved = disabledList.find(
            (r) => r.name.toLowerCase() === item.label.toLowerCase()
          );
          const targetPath = saved?.path || item.program;
          if (!targetPath) {
            throw new Error("未找到应用路径，请在系统设置中重新添加");
          }
          await ctx.exec("osascript", [
            "-e",
            "on run argv",
            "-e",
            'tell application "System Events" to make login item at end with properties {path:(item 1 of argv), hidden:false}',
            "-e",
            "end run",
            "--",
            targetPath,
          ]);
          writeDisabledLoginItems(
            ctx.disabledLoginItemsFile,
            disabledList.filter((r) => r.name.toLowerCase() !== item.label.toLowerCase())
          );
          results.push({ id, name: item.name, ok: true, message: "已重新加入登录项" });
        }
      } else if (item.kind === "app-helper") {
        if (!req.enable) {
          await ctx.exec("launchctl", ["bootout", `gui/${ctx.uid}/${item.label}`]).catch(() => {});
          await ctx.exec("launchctl", ["disable", `gui/${ctx.uid}/${item.label}`]);
          results.push({ id, name: item.name, ok: true, message: "已停用（重启对应应用可能重新激活）" });
        } else {
          await ctx.exec("launchctl", ["enable", `gui/${ctx.uid}/${item.label}`]);
          results.push({ id, name: item.name, ok: true, message: "已重新允许运行" });
        }
      }
    } catch (err) {
      results.push({
        id,
        name: item.name,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const overview = await listStartupItems(deps);
  return {
    ok: results.every((r) => r.ok),
    results,
    overview,
  };
}

export async function openMacLoginItemsSettings(deps?: StartupManagerDeps): Promise<void> {
  const ctx = resolvePaths(deps);
  await ctx.exec("open", ["x-apple.systempreferences:com.apple.LoginItems-Settings.extension"]);
}
