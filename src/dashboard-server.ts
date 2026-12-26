import { deferSocketClose } from "./socket-close.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAutoFix } from "./auto-fixer.js";
import {
  CleanerBadRequestError,
  CleanerConflictError,
  CleanerCoordinator,
  CleanerNotFoundError,
} from "./cleaner/coordinator.js";
import type { CleanerScope, CleanPreviewRequest } from "./cleaner/types.js";
import { getDefaultCleanerConfig, saveConfig, type AppConfig, type CleanerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { GuardEngine } from "./guard.js";
import {
  enableGateSystemProxy,
  getLaunchAtLoginStatus,
  getSystemProxyStatus,
  restoreSystemProxy,
  setLaunchAtLogin,
} from "./macos-proxy.js";
import type { MihomoClient } from "./mihomo.js";
import {
  runNetworkDetection,
  type NetworkDetectorProbes,
  type NetworkDetectorReport,
} from "./network-detector.js";
import type { GateProxyServer } from "./proxy-server.js";
import { evaluateDomainRouting } from "./rules-engine.js";
import {
  listStartupItems,
  openMacLoginItemsSettings,
  toggleStartupItems,
} from "./startup-manager.js";
import {
  getSystemOverview,
  quitTargetApp,
} from "./system-optimizer.js";
import type { Watchdog } from "./watchdog.js";

function resolvePublicDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "../../public"), // dist/src -> project/public
    path.resolve(thisDir, "../public"), // src -> project/public
    path.resolve(process.cwd(), "public"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return candidates[0];
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

class InvalidRequest extends Error {}

function publicConfig(config: AppConfig) {
  const { mihomoSecret, mihomoSocketPath, mihomoTcpUrl, ...visible } = config;
  return { ...visible, launchAtLogin: getLaunchAtLoginStatus() };
}

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1_048_576) {
        reject(new InvalidRequest("请求内容过大"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (size > 1_048_576) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({} as T);
        return;
      }
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        resolve(value as T);
      } catch {
        reject(new InvalidRequest("需要有效的 JSON 对象"));
      }
    });
    req.on("error", reject);
  });
}

// The menu reports current routing. The dashboard also tracks whether the
// gate has actually handled traffic since startup.
export function statusHealth(blocked: boolean, routingWarning: boolean,
  coverage: {systemRouted: boolean; observed: boolean}) {
  const networkHealth = blocked ? "danger" : routingWarning ? "warn" : "safe";
  const health = networkHealth === "safe" && (!coverage.systemRouted || !coverage.observed)
    ? "warn" : networkHealth;
  return {networkHealth, health};
}

export class DashboardServer {
  private config: AppConfig;
  private mihomo: MihomoClient;
  private guard: GuardEngine;
  private store: Store;
  private proxyServer: GateProxyServer;
  private watchdog: Watchdog;
  private onConfigUpdated?: (cfg: AppConfig) => void;
  private clashVergeDir?: string;
  private detectorProbes?: NetworkDetectorProbes;
  private latestDetectorReport: NetworkDetectorReport | null = null;
  private cleaner: CleanerCoordinator;

  private server: http.Server | null = null;
  private publicDir = resolvePublicDir();

  constructor(deps: {
    config: AppConfig;
    mihomo: MihomoClient;
    guard: GuardEngine;
    store: Store;
    proxyServer: GateProxyServer;
    watchdog: Watchdog;
    onConfigUpdated?: (cfg: AppConfig) => void;
    clashVergeDir?: string;
    detectorProbes?: NetworkDetectorProbes;
    cleaner?: CleanerCoordinator;
  }) {
    this.config = deps.config;
    this.mihomo = deps.mihomo;
    this.guard = deps.guard;
    this.store = deps.store;
    this.proxyServer = deps.proxyServer;
    this.watchdog = deps.watchdog;
    this.onConfigUpdated = deps.onConfigUpdated;
    this.clashVergeDir = deps.clashVergeDir;
    this.detectorProbes = deps.detectorProbes;
    this.cleaner =
      deps.cleaner ??
      new CleanerCoordinator(
        () => this.config.cleaner ?? getDefaultCleanerConfig(),
        (next: CleanerConfig) => {
          const saved = saveConfig({ ...this.config, cleaner: next });
          this.config = saved;
          if (this.onConfigUpdated) this.onConfigUpdated(saved);
          return saved.cleaner!;
        },
        this.store
      );
  }

  getAddress(): { host: string; port: number } | null {
    const addr = this.server?.address();
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

  start(portOverride?: number): Promise<number> {
    if (this.server) {
      return Promise.resolve(this.getAddress()?.port || this.config.dashboardPort);
    }

    const listenPort = portOverride !== undefined ? portOverride : this.config.dashboardPort;
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      server.on("connection", deferSocketClose);
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        this.server = server;
        const addr = server.address();
        resolve(addr && typeof addr !== "string" ? addr.port : listenPort);
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(listenPort, "127.0.0.1");
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      const srv = this.server;
      this.server = null;
      srv.close(() => resolve());
    });
  }

  private get liveProxyPort(): number {
    return this.proxyServer.getAddress()?.port ?? this.config.proxyPort;
  }

  private get liveConfig(): AppConfig {
    return { ...this.config, proxyPort: this.liveProxyPort };
  }

  private async buildStatusPayload() {
    const systemProxy = await getSystemProxyStatus(
      this.liveProxyPort,
      this.config.upstreamPort
    );

    this.watchdog.flushTraffic();
    const clash = this.guard.getClashSnapshot();
    const exitIp = this.guard.getExitIpState();
    const claudeDecision = this.guard.evaluate("claude.ai");
    const audit = this.guard.auditAllProtectedDomains();
    const primaryNode = this.guard.getPrimaryClaudeNodeInfo();
    const gateStats = this.proxyServer.getStats();
    const socksCovered = (!systemProxy.socksEnabled && process.platform !== "darwin") ||
      (systemProxy.socksEnabled && ["localhost", "127.0.0.1"].includes(systemProxy.socksHost ?? "") && systemProxy.socksPort === this.liveProxyPort);
    const coverage = {
      systemRouted: systemProxy.pointingToGate && socksCovered,
      observed: gateStats.protectedRequests > gateStats.blockedRequests,
      locked: this.guard.manualLock,
    };
    const noProxyActive =
      clash.connected &&
      !clash.configs?.tun?.enable &&
      !systemProxy.pointingToGate &&
      !systemProxy.pointingToUpstream;

    const {networkHealth, health} = statusHealth(
      claudeDecision.action === "BLOCK" || audit.dangerCount > 0,
      claudeDecision.action === "WARN" || audit.warnCount > 0 || audit.globalRisk ||
        noProxyActive || (clash.connected && audit.missingExplicitRuleDomains.length > 0),
      coverage
    );

    const activeAlerts: Array<{
      level: "danger" | "warn";
      code: string;
      title: string;
      detail: string;
      fixHint: string;
      yamlSnippet?: string;
    }> = [];

    if (claudeDecision.action === "BLOCK") {
      activeAlerts.push({
        level: "danger",
        code: claudeDecision.reasonCode,
        title: "Claude 访问当前处于阻断保护状态",
        detail: claudeDecision.message,
        fixHint: claudeDecision.fixHint,
        yamlSnippet: claudeDecision.yamlSnippet,
      });
    } else if (claudeDecision.action === "WARN") {
      activeAlerts.push({
        level: "warn",
        code: claudeDecision.reasonCode,
        title: "检测到潜在路由风险",
        detail: claudeDecision.message,
        fixHint: claudeDecision.fixHint,
        yamlSnippet: claudeDecision.yamlSnippet,
      });
    }

    if (noProxyActive) {
      activeAlerts.push({
        level: "warn",
        code: "NO_PROXY_ACTIVE",
        title: "当前系统代理与 TUN 均未开启（网络未走代理）",
        detail:
          "检测到 Clash TUN 未开启且系统代理未指向 DevDock 或 Clash，浏览器访问 Claude 可能正通过本地宽带直接联网！",
        fixHint: "请在 Clash Verge 开启 TUN，或点击下方一键将系统代理接入 DevDock。",
      });
    }

    if (audit.globalRisk && clash.configs?.mode !== "global") {
      activeAlerts.push({
        level: "warn",
        code: "GLOBAL_GROUP_DIRECT",
        title: "GLOBAL 策略组当前指向 DIRECT（潜在手误风险）",
        detail:
          "虽然当前在规则模式下运行正常，但如果误触将 Clash Verge 切换到【全局模式 (Global)】，所有流量会立即直连！",
        fixHint:
          "建议在 Clash Verge 的「代理 -> GLOBAL」中提前选择一个合规非直连节点作为安全备份。",
      });
    }

    if (audit.missingExplicitRuleDomains.length > 0 && clash.connected) {
      activeAlerts.push({
        level: "warn",
        code: "MISSING_ECOSYSTEM_RULES",
        title: `${audit.missingExplicitRuleDomains.length} 个 Claude 关联域名未配置显式代理规则`,
        detail: `包括 ${audit.missingExplicitRuleDomains.slice(0, 6).join(", ")}${
          audit.missingExplicitRuleDomains.length > 6 ? " 等" : ""
        }，目前靠兜底规则转发。`,
        fixHint: "可在下方「规则体检」区域一键复制完整 Clash 覆写规则并粘贴到 Clash Verge。",
        yamlSnippet: audit.recommendedYamlSnippet,
      });
    }

    if (!coverage.systemRouted || !coverage.observed) {
      activeAlerts.push({
        level: "warn", code: "COVERAGE_INCOMPLETE",
        title: coverage.systemRouted ? "尚未观察到受管请求" : "系统代理未完整接入门禁",
        detail: coverage.systemRouted ? "本轮尚未放行受保护域名请求。个别应用可能忽略系统代理。" :
          "仅经过门禁的请求可以提前阻断。TUN 巡检只能处理已识别的连接。",
        fixHint: "检查系统代理及 Claude 客户端的代理设置。",
      });
    }
    return {
      coverage,
      networkHealth,
      verifyingNetwork: this.watchdog.verifyingNetwork &&
        !coverage.locked && clash.configs?.mode !== "direct" &&
        ["REGION_UNVERIFIED", "EXIT_IP_UNKNOWN", "CLASH_OFFLINE", "NODE_CHANGE_PENDING"].includes(claudeDecision.reasonCode),
      health,
      regionPolicy: this.guard.regionPolicy,
      nodeChange: this.guard.approval?.change ?? null,
      timestamp: new Date().toISOString(),
      gate: {
        proxyAddress: `127.0.0.1:${this.proxyServer.getAddress()?.port || this.config.proxyPort}`,
        dashboardAddress: `127.0.0.1:${this.getAddress()?.port || this.config.dashboardPort}`,
        upstreamAddress: `${this.config.upstreamHost}:${this.config.upstreamPort}`,
        stats: gateStats,
        dbBlockedTotal: this.store.getBlockedCount(),
      },
      clash: {
        connected: clash.connected,
        version: clash.version,
        endpoint: { kind: this.mihomo.getEndpoint().kind },
        mode: clash.configs?.mode || "unknown",
        tunEnabled: Boolean(clash.configs?.tun?.enable),
        tunDevice: clash.configs?.tun?.device || "",
        sniffing: Boolean(clash.configs?.sniffing),
        mixedPort: clash.configs?.["mixed-port"] || this.config.upstreamPort,
        primaryGroup: primaryNode.group,
        primaryChain: primaryNode.chain,
        primaryLeafNode: primaryNode.leaf,
        rulesCount: clash.rules.length,
        lastSyncAt: clash.lastSyncAt,
        lastError: clash.lastError,
      },
      exitIp,
      systemProxy,
      activeAlerts,
      hasFixableIssues: clash.connected && !coverage.locked && (noProxyActive || audit.globalRisk || audit.missingExplicitRuleDomains.length > 0 || Boolean(this.latestDetectorReport?.hasFixableIssues)),
      autoQuit: this.config.autoQuit,
      detectorSummary: this.latestDetectorReport
        ? {
            checkedAt: this.latestDetectorReport.checkedAt,
            totalScore: this.latestDetectorReport.totalScore,
            grade: this.latestDetectorReport.grade,
            networkType: this.latestDetectorReport.proxyPurity.networkType,
            hosting: this.latestDetectorReport.proxyPurity.hosting,
            proxy: this.latestDetectorReport.proxyPurity.proxy,
            dnsLeaked: this.latestDetectorReport.dnsLeak.leakedToBanned,
            ipv6Leaked: this.latestDetectorReport.ipv6Leak.leaked,
            endpoints: this.latestDetectorReport.endpoints,
          }
        : null,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
      const host = req.headers.host?.toLowerCase();
      const port = req.socket.localPort;
      const origin = req.headers.origin;
      if ((host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
          (origin !== undefined && origin !== `http://${host}`) ||
          req.headers["sec-fetch-site"] === "cross-site") {
        sendJson(res, 403, { error: "仅允许本机控制台访问" });
        return;
      }
      if ((req.method === "POST" || req.method === "PUT") &&
          (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0) &&
          req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
        sendJson(res, 415, { error: "需要 application/json" });
        return;
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (pathname === "/api/actions/network-changed" && method === "POST") {
        void this.watchdog.networkChanged();
        sendJson(res, 202, { ok: true });
        return;
      }
      if (pathname === "/api/actions/claude-lock" && method === "POST") {
        const body = await readJsonBody<{ locked: boolean }>(req);
        if (typeof body?.locked !== "boolean") throw new InvalidRequest("缺少锁定状态");
        this.guard.setManualLock(body.locked);
        if (!body.locked) void this.watchdog.networkChanged();
        else void this.watchdog.syncOnce(true);
        sendJson(res, 200, { locked: this.guard.manualLock });
        return;
      }
      if (pathname === "/api/status" && method === "GET") {
        sendJson(res, 200, await this.buildStatusPayload());
        return;
      }

      if (pathname === "/api/audit" && method === "GET") {
        sendJson(res, 200, this.guard.auditAllProtectedDomains());
        return;
      }

      if (pathname === "/api/check" && method === "GET") {
        const domain = url.searchParams.get("domain") || "";
        if (!domain.trim()) {
          sendJson(res, 400, { error: "Missing domain query parameter" });
          return;
        }
        const clash = this.guard.getClashSnapshot();
        const decision = this.guard.evaluate(domain);
        const route = clash.connected
          ? evaluateDomainRouting(
              domain,
              clash.configs?.mode || "rule",
              clash.rules,
              clash.proxies
            )
          : null;
        sendJson(res, 200, { decision, route });
        return;
      }

      if (pathname === "/api/stats" && method === "GET") {
        this.watchdog.flushTraffic();
        const rangeParam = url.searchParams.get("range") || "24h";
        const rangeHours =
          rangeParam === "7d" ? 24 * 7 : rangeParam === "30d" ? 24 * 30 : 24;
        const stats = this.store.getStats(rangeHours);
        sendJson(res, 200, {
          ...stats,
          gateStats: this.proxyServer.getStats(),
        });
        return;
      }

      if (pathname === "/api/events" && method === "GET") {
        const requested = Number(url.searchParams.get("limit") || 100);
        if (!Number.isSafeInteger(requested)) throw new InvalidRequest("事件数量必须是整数");
        const limit = Math.min(500, Math.max(1, requested));
        sendJson(res, 200, { events: this.store.getRecentEvents(limit) });
        return;
      }

      if (pathname === "/api/events" && method === "DELETE") {
        this.store.clearGuardEvents();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/config" && method === "GET") {
        sendJson(res, 200, publicConfig(this.config));
        return;
      }

      if (pathname === "/api/config" && method === "PUT") {
        const body = await readJsonBody<Partial<AppConfig> & { launchAtLogin?: boolean }>(req);
        for (const port of [body.proxyPort, body.upstreamPort]) {
          if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535))
            throw new InvalidRequest("端口必须是 1024 到 65535 的整数");
        }
        if (body.bannedCountries !== undefined && (!Array.isArray(body.bannedCountries) ||
            body.bannedCountries.some(c => typeof c !== "string" || !/^[a-z]{2}$/i.test(c.trim()))))
          throw new InvalidRequest("地区代码必须是两位字母");
        if (body.protectedDomains !== undefined && (!Array.isArray(body.protectedDomains) ||
            body.protectedDomains.some(d => typeof d?.domain !== "string" || !d.domain.trim() ||
              (d.category !== undefined && typeof d.category !== "string") ||
              (d.note !== undefined && typeof d.note !== "string"))))
          throw new InvalidRequest("域名配置无效");
        const clampInterval = (val: unknown, fallback: number): number => {
          const n = Number(val);
          return Number.isFinite(n) ? Math.min(600, Math.max(10, Math.round(n))) : fallback;
        };

        if (body.preferredRegion !== undefined && (typeof body.preferredRegion !== "string" ||
            !/^(?:[a-z]{2})?$/i.test(body.preferredRegion.trim()))) {
          sendJson(res, 400, {error: "请输入两位地区代码或留空"});
          return;
        }
        const merged: AppConfig = {
          ...this.config,
          ...(body.preferredRegion !== undefined ? {preferredRegion: body.preferredRegion.trim().toUpperCase()} : {}),
          ...(typeof body.strictMode === "boolean" ? { strictMode: body.strictMode } : {}),
          ...(typeof body.autoKillDirectLeaks === "boolean"
            ? { autoKillDirectLeaks: body.autoKillDirectLeaks }
            : {}),
          ...(typeof body.notificationsEnabled === "boolean"
            ? { notificationsEnabled: body.notificationsEnabled }
            : {}),
          ...(body.exitIpProbeIntervalSec !== undefined
            ? { exitIpProbeIntervalSec: clampInterval(body.exitIpProbeIntervalSec, this.config.exitIpProbeIntervalSec) }
            : {}),
          ...(body.proxyPort !== undefined
            ? { proxyPort: body.proxyPort }
            : {}),
          ...(body.upstreamPort !== undefined
            ? { upstreamPort: body.upstreamPort }
            : {}),
          ...(Array.isArray(body.bannedCountries) ? { bannedCountries: body.bannedCountries } : {}),
          ...(Array.isArray(body.protectedDomains) ? { protectedDomains: body.protectedDomains } : {}),
          ...(body.autoQuit !== undefined ? { autoQuit: body.autoQuit } : {}),
        };
        if ((merged.proxyPort > 0 && merged.proxyPort === merged.dashboardPort) || merged.upstreamPort === merged.dashboardPort ||
            merged.upstreamPort === merged.proxyPort || merged.upstreamPort === this.liveProxyPort)
          throw new InvalidRequest("控制台、门禁和上游端口不能重复");
        if (typeof body.launchAtLogin === "boolean") {
          setLaunchAtLogin(body.launchAtLogin);
        }
        const saved = saveConfig(merged);
        this.config = saved;
        this.watchdog.updateConfig(this.liveConfig);
        this.proxyServer.updateConfig(this.liveConfig);
        if (this.onConfigUpdated) {
          this.onConfigUpdated(saved);
        }
        sendJson(res, 200, publicConfig(saved));
        return;
      }

      if (pathname === "/api/detector" && method === "GET") {
        sendJson(res, 200, { report: this.latestDetectorReport });
        return;
      }

      if (pathname === "/api/detector/run" && method === "POST") {
        await this.watchdog.syncOnce(true);
        const sysProxy = await getSystemProxyStatus(
          this.liveProxyPort,
          this.config.upstreamPort
        );
        const report = await runNetworkDetection(
          {
            config: this.liveConfig,
            guard: this.guard,
            systemProxy: sysProxy,
          },
          this.detectorProbes
        );
        this.latestDetectorReport = report;
        sendJson(res, 200, { ok: true, report });
        return;
      }

      if (pathname === "/api/actions/auto-fix" && method === "POST") {
        const body = await readJsonBody<{ includeSystemProxy?: boolean }>(req);
        if (body.includeSystemProxy !== undefined && typeof body.includeSystemProxy !== "boolean")
          throw new InvalidRequest("代理开关无效");
        const report = await runAutoFix(
          {
            config: this.liveConfig,
            mihomo: this.mihomo,
            guard: this.guard,
            store: this.store,
            watchdog: this.watchdog,
          },
          {
            includeSystemProxy: Boolean(body.includeSystemProxy),
            clashVergeDir: this.clashVergeDir,
          }
        );
        await this.watchdog.syncOnce(true);
        if (this.latestDetectorReport) {
          const sysProxy = await getSystemProxyStatus(
            this.liveProxyPort,
            this.config.upstreamPort
          );
          this.latestDetectorReport = await runNetworkDetection(
            {
              config: this.liveConfig,
              guard: this.guard,
              systemProxy: sysProxy,
            },
            this.detectorProbes
          );
        }
        sendJson(res, 200, {
          ok: report.ok,
          report,
          detectorReport: this.latestDetectorReport,
          status: await this.buildStatusPayload(),
          audit: this.guard.auditAllProtectedDomains(),
        });
        return;
      }

      if (pathname === "/api/actions/probe-ip" && method === "POST") {
        await this.watchdog.probeIpNow(true);
        sendJson(res, 200, { ok: true, exitIp: this.guard.getExitIpState() });
        return;
      }

      if (pathname === "/api/actions/proxy" && method === "POST") {
        const body = await readJsonBody<{ enable?: boolean }>(req);
        if (typeof body.enable !== "boolean") throw new InvalidRequest("需要明确指定代理开关");
        const status = body.enable
          ? await enableGateSystemProxy(this.liveProxyPort, this.config.upstreamPort)
          : await restoreSystemProxy(this.liveProxyPort, this.config.upstreamPort);
        sendJson(res, 200, { ok: true, systemProxy: status });
        return;
      }

      if (pathname === "/api/system/overview" && method === "GET") {
        sendJson(res, 200, await getSystemOverview(this.config.autoQuit));
        return;
      }

      if (pathname === "/api/system/caches" && method === "GET") {
        sendJson(res, 200, { categories: await this.cleaner.scanLegacyCaches() });
        return;
      }

      if (pathname === "/api/system/clean-caches" && method === "POST") {
        const body = await readJsonBody<{ ids?: string[]; scanId?: string }>(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (ids.length === 0) {
          sendJson(res, 400, { error: "请至少选择一项缓存" });
          return;
        }
        try {
          sendJson(res, 200, await this.cleaner.cleanLegacyCaches(ids, body.scanId));
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("Unsupported cache category"))
            throw new InvalidRequest("未知的缓存分类");
          throw err;
        }
        return;
      }

      // === Space Cleaner Unified Async API ===
      if (pathname === "/api/cleaner/overview" && method === "GET") {
        sendJson(res, 200, await this.cleaner.getOverview());
        return;
      }

      if (pathname === "/api/cleaner/scan" && method === "POST") {
        const body = await readJsonBody<{ scopes?: CleanerScope[] }>(req);
        sendJson(res, 202, this.cleaner.startScanJob(body.scopes));
        return;
      }

      if (pathname === "/api/cleaner/preview" && method === "POST") {
        const body = await readJsonBody<CleanPreviewRequest>(req);
        const plan = await this.cleaner.createPreview(body);
        sendJson(res, 200, {
          ...plan,
          resolvedTargets: plan.resolvedTargets.map(({ authorizedTargets, ...target }) => ({
            ...target, authorizedTargetCount: authorizedTargets.length,
          })),
        });
        return;
      }

      if (pathname === "/api/cleaner/clean" && method === "POST") {
        const body = await readJsonBody<{ planId?: string; confirm?: boolean }>(req);
        if (typeof body.planId !== "string" || !body.planId.trim()) {
          throw new InvalidRequest("缺少有效的 planId");
        }
        sendJson(res, 202, this.cleaner.startCleanJob(body.planId.trim(), body.confirm === true));
        return;
      }

      if (pathname === "/api/cleaner/empty-trash" && method === "POST") {
        const body = await readJsonBody<{ scanId?: string; confirm?: boolean }>(req);
        if (typeof body.scanId !== "string" || !body.scanId.trim()) {
          throw new InvalidRequest("缺少有效的 scanId");
        }
        sendJson(res, 202, this.cleaner.startEmptyTrashJob(body.scanId.trim(), body.confirm === true));
        return;
      }

      const jobMatch = pathname.match(/^\/api\/cleaner\/jobs\/([a-zA-Z0-9_-]+)$/);
      if (jobMatch && method === "GET") {
        sendJson(res, 200, this.cleaner.getJob(jobMatch[1]));
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/cleaner\/jobs\/([a-zA-Z0-9_-]+)\/cancel$/);
      if (cancelMatch && method === "POST") {
        sendJson(res, 200, this.cleaner.cancelJob(cancelMatch[1]));
        return;
      }

      if (pathname === "/api/cleaner/reveal" && method === "POST") {
        const body = await readJsonBody<{ scanId?: string; id?: string }>(req);
        if (typeof body.scanId !== "string" || typeof body.id !== "string") {
          throw new InvalidRequest("缺少 scanId 或 id");
        }
        await this.cleaner.revealItem(body.scanId, body.id);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/cleaner/config" && method === "GET") {
        sendJson(res, 200, this.cleaner.getCurrentConfig());
        return;
      }

      if (pathname === "/api/cleaner/config" && method === "PUT") {
        const body = await readJsonBody<Partial<CleanerConfig>>(req);
        sendJson(res, 200, this.cleaner.updateConfig(body));
        return;
      }

      if (pathname === "/api/cleaner/ignore" && method === "POST") {
        const body = await readJsonBody<{ scanId?: string; id?: string; ignored?: boolean }>(req);
        if (
          typeof body.scanId !== "string" ||
          typeof body.id !== "string" ||
          typeof body.ignored !== "boolean"
        ) {
          throw new InvalidRequest("缺少有效的忽略参数");
        }
        sendJson(res, 200, this.cleaner.setIgnored(body.scanId, body.id, body.ignored));
        return;
      }

      if (pathname === "/api/cleaner/history" && method === "GET") {
        const requested = Number(url.searchParams.get("limit") || 50);
        if (!Number.isSafeInteger(requested) || requested < 1) {
          throw new InvalidRequest("limit 必须是正整数");
        }
        sendJson(res, 200, this.cleaner.getHistory(requested));
        return;
      }

      if (pathname === "/api/cleaner/history" && method === "DELETE") {
        this.cleaner.clearHistory();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/system/quit-app" && method === "POST") {
        const body = await readJsonBody<{ name?: string; pids?: number[]; force?: boolean }>(req);
        if (typeof body.name !== "string" || !Array.isArray(body.pids) ||
            (body.force !== undefined && typeof body.force !== "boolean")) throw new InvalidRequest("进程参数无效");
        const resObj = await quitTargetApp({
          name: body.name || "",
          pids: body.pids,
          force: Boolean(body.force),
        });
        sendJson(res, resObj.ok ? 200 : 400, resObj);
        return;
      }

      if (pathname === "/api/system/auto-quit" && method === "GET") {
        sendJson(res, 200, this.config.autoQuit);
        return;
      }

      if (pathname === "/api/system/auto-quit" && method === "PUT") {
        const body = await readJsonBody<{ enabled?: boolean; excludeApps?: string[] }>(req);
        const merged: AppConfig = {
          ...this.config,
          autoQuit: {
            enabled: typeof body.enabled === "boolean" ? body.enabled : this.config.autoQuit.enabled,
            excludeApps: Array.isArray(body.excludeApps)
              ? body.excludeApps
              : this.config.autoQuit.excludeApps,
          },
        };
        const saved = saveConfig(merged);
        this.config = saved;
        this.watchdog.updateConfig(this.liveConfig);
        this.proxyServer.updateConfig(this.liveConfig);
        if (this.onConfigUpdated) {
          this.onConfigUpdated(saved);
        }
        sendJson(res, 200, saved.autoQuit);
        return;
      }

      if (pathname === "/api/system/startup" && method === "GET") {
        sendJson(res, 200, await listStartupItems());
        return;
      }

      if (pathname === "/api/system/startup/toggle" && method === "POST") {
        const body = await readJsonBody<{ id?: string; ids?: string[]; enable?: boolean }>(req);
        if (typeof body.enable !== "boolean") {
          throw new InvalidRequest("缺少有效的开关状态 enable");
        }
        const ids = Array.isArray(body.ids)
          ? body.ids
          : typeof body.id === "string"
          ? [body.id]
          : [];
        if (ids.length === 0 || ids.some((x) => typeof x !== "string" || !x.trim())) {
          throw new InvalidRequest("缺少有效的启动项 ID");
        }
        sendJson(res, 200, await toggleStartupItems({ ids, enable: body.enable }));
        return;
      }

      if (pathname === "/api/system/startup/open-settings" && method === "POST") {
        await openMacLoginItemsSettings();
        sendJson(res, 200, { ok: true });
        return;
      }

      // Static assets
      if (method === "GET") {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const target = path.resolve(this.publicDir, rel);
        if (!target.startsWith(this.publicDir + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const content = fs.readFileSync(target);
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Content-Length": content.length,
        });
        res.end(content);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      if (err instanceof InvalidRequest) {
        sendJson(res, 400, { error: err.message });
      } else if (
        err instanceof CleanerBadRequestError ||
        err instanceof CleanerConflictError ||
        err instanceof CleanerNotFoundError
      ) {
        sendJson(res, err.status, { error: err.message });
      } else {
        sendJson(res, 500, { error: (err as Error).message });
      }
    }
  }
}
