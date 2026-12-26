import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DomainCategory =
  | "core"
  | "artifacts"
  | "mcp"
  | "telemetry"
  | "billing"
  | "support"
  | "custom";

export interface ProtectedDomainEntry {
  domain: string;
  category: DomainCategory;
  note?: string;
}

export interface AutoQuitConfig {
  enabled: boolean;
  excludeApps: string[];
}

export interface CleanerConfig {
  configRevision: string;
  projectRoots: string[];
  discoveredProjectRoots: string[];
  modelRoots: string[];
  excludePaths: string[];
  ignoredItemPaths: string[];
  staleThresholdDays: number;
}

export interface AppConfig {
  proxyPort: number;
  dashboardPort: number;
  upstreamHost: string;
  upstreamPort: number;
  mihomoSocketPath: string;
  mihomoTcpUrl: string;
  mihomoSecret: string;
  preferredRegion?: string;
  bannedCountries: string[];
  strictMode: boolean;
  autoKillDirectLeaks: boolean;
  notificationsEnabled: boolean;
  exitIpProbeIntervalSec: number;
  protectedDomains: ProtectedDomainEntry[];
  autoQuit: AutoQuitConfig;
  cleaner?: CleanerConfig;
}

export const DEFAULT_AUTO_QUIT_EXCLUDES = [
  "Finder",
  "DevDock",
  "WeChat",
  "微信",
  "Deskflow",
  "System Settings",
  "系统设置",
  "Terminal",
  "终端",
  "iTerm2",
  "WeType",
  "Antigravity",
];

export const DEFAULT_PROTECTED_DOMAINS: ProtectedDomainEntry[] = [
  // Core Anthropic & Claude
  { domain: "anthropic.com", category: "core", note: "Anthropic 核心域名与 API" },
  { domain: "claude.ai", category: "core", note: "Claude Web 主站" },
  { domain: "claude.com", category: "core", note: "Claude 跳转与主域" },
  { domain: "claude.app", category: "core", note: "Claude 客户端" },
  { domain: "claude.dev", category: "core", note: "Claude 开发者域" },
  { domain: "claude.new", category: "core", note: "Claude 快捷入口" },
  { domain: "claude.site", category: "core", note: "Claude 站点" },
  { domain: "clau.de", category: "core", note: "Claude 短域名" },
  { domain: "chatbotclaude.com", category: "core", note: "Claude 关联域" },
  { domain: "ant.dev", category: "core", note: "Anthropic 开发者域" },
  { domain: "antspace.dev", category: "core", note: "Anthropic 服务域" },
  { domain: "anthropic.team", category: "core", note: "Anthropic Team" },
  { domain: "claudeacademy.com", category: "core", note: "Claude Academy" },
  { domain: "claudestudio.com", category: "core", note: "Claude Studio" },
  { domain: "servd-anthropic-website.b-cdn.net", category: "core", note: "Anthropic 官网 CDN" },
  // Artifacts & Downloads
  { domain: "claudeusercontent.com", category: "artifacts", note: "Artifacts 与用户内容" },
  { domain: "downloads.claude.ai", category: "artifacts", note: "Claude Code / 客户端下载" },
  // MCP
  { domain: "modelcontextprotocol.io", category: "mcp", note: "MCP 官方域" },
  { domain: "claudemcpclient.com", category: "mcp", note: "Claude MCP 客户端域" },
  { domain: "claudemcpcontent.com", category: "mcp", note: "Claude MCP 内容域" },
  // Telemetry & Logging
  { domain: "sentry.io", category: "telemetry", note: "错误日志上报 (Sentry)" },
  { domain: "statsig.com", category: "telemetry", note: "功能开关与实验 (Statsig)" },
  { domain: "growthbook.io", category: "telemetry", note: "灰度实验 (GrowthBook)" },
  { domain: "usefathom.com", category: "telemetry", note: "访问统计 (Fathom)" },
  { domain: "http-intake.logs.us5.datadoghq.com", category: "telemetry", note: "Claude Code 日志上报" },
  { domain: "browser-intake-us5-datadoghq.com", category: "telemetry", note: "浏览器端日志上报" },
  // Billing & Support
  { domain: "stripe.com", category: "billing", note: "订阅与支付风控 (Stripe)" },
  { domain: "intercom.io", category: "support", note: "客服组件 (Intercom)" },
  { domain: "intercomcdn.com", category: "support", note: "客服静态资源 (Intercom CDN)" },
];

export const DEFAULT_BANNED_COUNTRIES = ["CN", "HK", "MO", "RU", "KP", "IR", "BY", "SY", "CU"];

export function getDataDir(): string {
  const custom = process.env.CLAUDEBAN_DATA_DIR;
  if (custom && custom.trim()) {
    return path.resolve(custom.trim());
  }
  return path.join(os.homedir(), ".claudeban");
}

export function ensureDataDir(): string {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getConfigPath(): string {
  return path.join(getDataDir(), "config.json");
}

export function getDefaultCleanerConfig(
  homeDir = os.homedir(),
  cwd = process.cwd()
): CleanerConfig {
  const codingDir = path.join(homeDir, "coding");
  const projectRoots: string[] = [];
  if (fs.existsSync(codingDir)) {
    projectRoots.push(path.resolve(codingDir));
  }

  const candidateProjectDirs = [
    path.join(homeDir, "Projects"),
    path.join(homeDir, "Developer"),
  ];
  const discoveredProjectRoots: string[] = [];
  for (const dir of candidateProjectDirs) {
    const resolved = path.resolve(dir);
    if (!projectRoots.includes(resolved) && fs.existsSync(resolved)) {
      discoveredProjectRoots.push(resolved);
    }
  }

  const modelsDir = path.join(homeDir, "Models");
  const modelRoots: string[] = fs.existsSync(modelsDir) ? [path.resolve(modelsDir)] : [];

  const excludePaths = Array.from(
    new Set([path.resolve(getDataDir()), path.resolve(cwd)])
  );

  return {
    configRevision: randomUUID(),
    projectRoots,
    discoveredProjectRoots,
    modelRoots,
    excludePaths,
    ignoredItemPaths: [],
    staleThresholdDays: 90,
  };
}

function normalizePathList(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (resolved === path.parse(resolved).root) continue;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export function normalizeCleanerConfig(
  raw: unknown,
  fallback: CleanerConfig
): CleanerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ...fallback,
      projectRoots: [...fallback.projectRoots],
      discoveredProjectRoots: [...fallback.discoveredProjectRoots],
      modelRoots: [...fallback.modelRoots],
      excludePaths: [...fallback.excludePaths],
      ignoredItemPaths: [...fallback.ignoredItemPaths],
    };
  }
  const obj = raw as Partial<CleanerConfig>;
  const staleRaw = Number(obj.staleThresholdDays);
  const staleThresholdDays = Number.isFinite(staleRaw)
    ? Math.min(730, Math.max(7, Math.round(staleRaw)))
    : fallback.staleThresholdDays;

  return {
    configRevision:
      typeof obj.configRevision === "string" && obj.configRevision.trim()
        ? obj.configRevision.trim()
        : fallback.configRevision,
    projectRoots: normalizePathList(obj.projectRoots, fallback.projectRoots),
    discoveredProjectRoots: normalizePathList(
      obj.discoveredProjectRoots,
      fallback.discoveredProjectRoots
    ),
    modelRoots: normalizePathList(obj.modelRoots, fallback.modelRoots),
    excludePaths: Array.from(
      new Set([
        ...fallback.excludePaths,
        ...normalizePathList(obj.excludePaths, []),
      ])
    ),
    ignoredItemPaths: normalizePathList(obj.ignoredItemPaths, fallback.ignoredItemPaths),
    staleThresholdDays,
  };
}

export function getDefaultConfig(): AppConfig {
  return {
    proxyPort: 17890,
    dashboardPort: 17891,
    upstreamHost: "127.0.0.1",
    upstreamPort: 7897,
    mihomoSocketPath: "",
    mihomoTcpUrl: "http://127.0.0.1:9097",
    mihomoSecret: "",
    preferredRegion: "",
    bannedCountries: [...DEFAULT_BANNED_COUNTRIES],
    strictMode: false,
    autoKillDirectLeaks: true,
    notificationsEnabled: true,
    exitIpProbeIntervalSec: 30,
    protectedDomains: DEFAULT_PROTECTED_DOMAINS.map((d) => ({ ...d })),
    autoQuit: {
      enabled: false,
      excludeApps: [...DEFAULT_AUTO_QUIT_EXCLUDES],
    },
    cleaner: getDefaultCleanerConfig(),
  };
}

function normalizeAutoQuit(raw: unknown, fallback: AutoQuitConfig): AutoQuitConfig {
  if (!raw || typeof raw !== "object") {
    return { enabled: fallback.enabled, excludeApps: [...fallback.excludeApps] };
  }
  const obj = raw as Partial<AutoQuitConfig>;
  const excludeApps = Array.isArray(obj.excludeApps)
    ? Array.from(new Set(obj.excludeApps.map((x) => String(x).trim()).filter(Boolean)))
    : [...fallback.excludeApps];
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : fallback.enabled,
    excludeApps,
  };
}

function writeConfig(config: AppConfig): void {
  const file = getConfigPath();
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function loadConfig(): AppConfig {
  ensureDataDir();
  const cfgPath = getConfigPath();
  const defaults = getDefaultConfig();
  if (!fs.existsSync(cfgPath)) {
    writeConfig(defaults);
    return defaults;
  }
  if (process.platform !== "win32") {
    const info = fs.lstatSync(cfgPath);
    if (info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077)) {
      fs.chmodSync(cfgPath, 0o600);
    }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Partial<AppConfig>;
    return {
      ...defaults,
      ...raw,
      preferredRegion: typeof raw.preferredRegion === "string" ? raw.preferredRegion.trim().toUpperCase() : "",
      bannedCountries: Array.isArray(raw.bannedCountries)
        ? raw.bannedCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
        : defaults.bannedCountries,
      protectedDomains: Array.isArray(raw.protectedDomains)
        ? raw.protectedDomains
            .filter((d) => d && typeof d.domain === "string" && d.domain.trim())
            .map((d) => ({
              domain: normalizeHost(d.domain),
              category: d.category || "custom",
              note: d.note,
            }))
        : defaults.protectedDomains,
      autoQuit: normalizeAutoQuit(raw.autoQuit, defaults.autoQuit),
      cleaner: normalizeCleanerConfig(raw.cleaner, defaults.cleaner!),
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(config: AppConfig): AppConfig {
  ensureDataDir();
  const defaults = getDefaultConfig();
  const normalized: AppConfig = {
    ...config,
    bannedCountries: config.bannedCountries.map((c) => c.trim().toUpperCase()).filter(Boolean),
    protectedDomains: config.protectedDomains
      .map((d) => ({
        domain: normalizeHost(d.domain),
        category: d.category || "custom",
        note: d.note,
      }))
      .filter((d) => Boolean(d.domain)),
    autoQuit: normalizeAutoQuit(config.autoQuit, defaults.autoQuit),
    cleaner: normalizeCleanerConfig(config.cleaner, defaults.cleaner!),
  };
  writeConfig(normalized);
  return normalized;
}

export function normalizeHost(host: string): string {
  let clean = host.trim().toLowerCase();
  if (clean.startsWith("[")) {
    const idx = clean.indexOf("]");
    if (idx !== -1) {
      clean = clean.slice(1, idx);
    }
  } else {
    const colonCount = (clean.match(/:/g) || []).length;
    if (colonCount === 1) {
      clean = clean.split(":")[0];
    }
  }
  while (clean.endsWith(".")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

export function matchProtectedDomain(
  host: string,
  domains: ProtectedDomainEntry[]
): ProtectedDomainEntry | null {
  const clean = normalizeHost(host);
  if (!clean) return null;
  // Sort longest domain first for most specific match
  const sorted = [...domains].sort((a, b) => b.domain.length - a.domain.length);
  for (const entry of sorted) {
    const target = normalizeHost(entry.domain);
    if (!target) continue;
    if (clean === target || clean.endsWith(`.${target}`)) {
      return entry;
    }
  }
  return null;
}
