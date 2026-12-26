import { matchProtectedDomain, normalizeHost, type AppConfig } from "./config.js";
import { formatHourBucket, type Store, type TrafficDelta } from "./db.js";
import type { ExitIpProber } from "./exit-ip.js";
import type { GuardEngine } from "./guard.js";
import type { MihomoClient, MihomoConnection, MihomoRule } from "./mihomo.js";
import { getSystemProxyStatus } from "./macos-proxy.js";
import type { MacNotifier } from "./notifier.js";
import { normalizeType } from "./rules-engine.js";

interface TrackedConn {
  upload: number;
  download: number;
  domain: string;
  node: string;
  process: string;
  isClaude: boolean;
}

export class Watchdog {
  private config: AppConfig;
  private mihomo: MihomoClient;
  private exitIpProber: ExitIpProber;
  private guard: GuardEngine;
  private store: Store;
  private notifier: MacNotifier;

  private tickTimer: NodeJS.Timeout | null = null;
  private ipTimer: NodeJS.Timeout | null = null;
  private probeFailures = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;

  private cachedRules: MihomoRule[] = [];
  private lastRulesFetchAt = 0;
  private lastMode = "";
  private lastBannedIpLog = { key: "", at: 0 };
  private wasClashConnected: boolean | null = null;
  private lastOfflineAlertAt = 0;
  private lastNoProxyCheckAt = 0;
  private lastNoProxyAlertAt = 0;

  private trackedConns = new Map<string, TrackedConn>();
  private pendingDeltas = new Map<string, TrafficDelta>();
  private reportedLeaks = new Set<string>();
  private lastTick = Date.now();

  private pathRevision = 0;
  async networkChanged(): Promise<void> {
    const revision = ++this.pathRevision;
    this.guard.setRefreshing(true);
    await this.syncOnce(true);
    if (revision !== this.pathRevision) return;
    this.guard.setRefreshing(false);
    await this.probeIpNow();
  }

  constructor(
    config: AppConfig,
    mihomo: MihomoClient,
    exitIpProber: ExitIpProber,
    guard: GuardEngine,
    store: Store,
    notifier: MacNotifier
  ) {
    this.config = config;
    this.mihomo = mihomo;
    this.exitIpProber = exitIpProber;
    this.guard = guard;
    this.store = store;
    this.notifier = notifier;
  }

  updateConfig(config: AppConfig): void {
    const prevIpInterval = this.config.exitIpProbeIntervalSec;
    const regionChanged = this.config.preferredRegion !== config.preferredRegion;
    const upstreamChanged =
      config.upstreamHost !== this.config.upstreamHost ||
      config.upstreamPort !== this.config.upstreamPort;
    this.config = config;
    this.mihomo.updateConfig(config);
    this.exitIpProber.updateConfig(config);
    this.guard.updateConfig(config);
    this.notifier.setEnabled(config.notificationsEnabled);

    if (this.tickTimer && (upstreamChanged || regionChanged)) {
      void this.probeIpNow();
    } else if (this.tickTimer && prevIpInterval !== config.exitIpProbeIntervalSec) {
      this.scheduleProbe();
    }
  }

  // One deadline shared by periodic checks, node changes and retries.
  private scheduleProbe(): void {
    if (!this.tickTimer) return;
    if (this.ipTimer) clearTimeout(this.ipTimer);
    const state = this.guard.getExitIpState();
    const region = this.guard.regionPolicy;
    let delay = Math.max(10, this.config.exitIpProbeIntervalSec || 30);
    if (this.probeFailures) {
      delay = Math.min(delay, 10 * 2 ** (this.probeFailures - 1));
    } else if (state.countryJumped && region.expected && region.actual === region.expected) {
      // Preserve strict jump protection until a second reading proves stability.
      delay = 5;
    }
    this.ipTimer = setTimeout(() => void this.probeIpNow(), delay * 1000);
  }

  async start(): Promise<void> {
    this.store.pruneOldData(90);
    await this.syncOnce();
    await this.probeIpNow();

    this.lastTick = Date.now(); // Initial probing time is not a sleep/wake event.
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      const gap = now - this.lastTick;
      this.lastTick = now;
      if (this.guard.paused) this.guard.checkRegion();
      if (gap > 4000 || gap < 0) void this.networkChanged();
      else void this.syncOnce();
    }, 1000);

    this.scheduleProbe();

    this.flushTimer = setInterval(() => {
      this.flushTraffic();
    }, 10_000);

    this.pruneTimer = setInterval(() => {
      this.store.pruneOldData(90);
    }, 24 * 3600 * 1000);
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.ipTimer) {
      clearTimeout(this.ipTimer);
      this.ipTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.flushTraffic();
  }

  flushTraffic(): void {
    if (this.pendingDeltas.size === 0) return;
    const batch = Array.from(this.pendingDeltas.values());
    this.store.recordTrafficDeltas(batch);
    this.pendingDeltas.clear();
  }

  private probing: Promise<void> | null = null;
  async probeIpNow(clearJump = false): Promise<void> {
    if (this.probing) return this.probing;
    const run = async () => {
      // Do not associate a previous node's in-flight probe with its replacement.
      let generation: number;
      do {
        generation = this.guard.probeGeneration;
        await this.applyProbe(generation, clearJump);
      } while (generation !== this.guard.probeGeneration);
    };
    this.probing = run();
    try {
      await this.probing;
    } finally {
      this.probing = null;
      this.scheduleProbe();
    }
  }

  private async applyProbe(generation: number, clearJump: boolean) {
    if (clearJump) {
      this.exitIpProber.clearCountryJump();
    }
    const state = await this.exitIpProber.probeNow(this.guard.getClashSnapshot(),
      () => generation === this.guard.probeGeneration);
    if (generation !== this.guard.probeGeneration) return;
    this.guard.updateExitIpState(state);

    this.probeFailures = state.lastError ? Math.min(7, this.probeFailures + 1) : 0;

    if (!state.lastError && state.current && this.config.bannedCountries.includes(state.current.countryCode.toUpperCase())) {
      const nodeInfo = this.guard.getPrimaryClaudeNodeInfo();
      const dedupKey = `${state.current.ip}:${state.current.countryCode}`;
      const now = Date.now();
      const msg = `当前代理出口 IP (${state.current.ip}) 位于受限地区 ${state.current.country} (${state.current.countryCode})，节点「${nodeInfo.leaf}」已触发 Claude 访问熔断！`;
      const fix = `请在 Clash Verge 将「${nodeInfo.group}」切换到美国/日本/新加坡等合规节点。`;

      if (this.lastBannedIpLog.key !== dedupKey || now - this.lastBannedIpLog.at > 5 * 60_000) {
        this.lastBannedIpLog = { key: dedupKey, at: now };
        this.store.recordGuardEvent({
          ts: new Date().toISOString(),
          domain: "claude.ai",
          source: "watchdog_ip",
          action: "BLOCK",
          reasonCode: "BANNED_EXIT_COUNTRY",
          message: msg,
          fixHint: fix,
          clashMode: this.guard.getClashSnapshot().configs?.mode || "unknown",
          node: nodeInfo.leaf,
          exitIp: state.current.ip,
          exitCountry: state.current.countryCode,
          process: "exit-ip-prober",
        });
      }
      this.notifier.notify("watchdog_ip:banned", "DevDock 出口 IP 告警", `${state.current.countryCode} · ${state.current.ip}`, msg, true);
    }
  }

  async syncOnce(forceRulesRefresh = false): Promise<void> {
    // A manual repair must see a completed snapshot, even during a timer tick.
    if (this.syncing) {
      if (!forceRulesRefresh) return this.syncing;
      await this.syncing;
    }
    if (!this.syncing) {
      this.syncing = this.collectSnapshot(forceRulesRefresh).finally(() => { this.syncing = null; });
    }
    return this.syncing;
  }

  private retryingController = false;
  get verifyingNetwork(): boolean {
    const clash = this.guard.getClashSnapshot();
    if (!clash.connected) return this.retryingController || this.wasClashConnected === null;
    return !!this.probing && !this.guard.regionPolicy.actual && !this.guard.getExitIpState().lastError;
  }

  private async collectSnapshot(forceRulesRefresh: boolean, retry = true): Promise<void> {
    let stage = "控制接口";
    try {
      const [versionRes, configsRes, proxiesRes] = await Promise.all([
        this.mihomo.getVersion(),
        this.mihomo.getConfigs(),
        this.mihomo.getProxies(),
      ]);

      const now = Date.now();
      const modeChanged = this.lastMode && this.lastMode !== configsRes.mode;
      if (forceRulesRefresh || this.wasClashConnected === false || this.cachedRules.length === 0 || modeChanged || now - this.lastRulesFetchAt > 15_000) {
        stage = "规则读取";
        this.cachedRules = await this.mihomo.getRules();
        this.lastRulesFetchAt = now;
      }

      stage = "路由更新";
      const generation = this.guard.probeGeneration;
      this.guard.updateClashSnapshot({
        connected: true,
        version: versionRes.version || "unknown",
        configs: configsRes,
        proxies: proxiesRes,
        rules: this.cachedRules,
        lastSyncAt: new Date().toISOString(),
        lastError: null,
      });

      const currentMode = String(configsRes.mode || "rule").toLowerCase();
      if (currentMode !== this.lastMode) {
        const prevMode = this.lastMode;
        this.lastMode = currentMode;

        if (currentMode === "direct") {
          const msg = "检测到 Clash Verge 切换为了【直连模式 (Direct)】，DevDock 已自动启用全拦截防止封号！";
          const fix = "请在 Clash Verge 切回「规则模式 (Rule)」，或在控制台点击「一键切回规则模式」。";
          this.store.recordGuardEvent({
            ts: new Date().toISOString(),
            domain: "claude.ai",
            source: "watchdog_mode",
            action: "BLOCK",
            reasonCode: "CLASH_DIRECT_MODE",
            message: msg,
            fixHint: fix,
            clashMode: currentMode,
            node: "DIRECT",
            exitIp: this.exitIpProber.getState().current?.ip || "",
            exitCountry: this.exitIpProber.getState().current?.countryCode || "",
            process: "clash-verge",
          });
          this.notifier.notify(
            "watchdog_mode:direct",
            "警告：Clash Verge 已切到直连模式！",
            "Claude 访问已被门禁自动阻断",
            msg,
            true
          );
        } else if (prevMode) {
          // Mode changed (e.g. direct -> rule), re-probe exit IP
          void this.probeIpNow();
        }
      }

      if (this.wasClashConnected === true && generation !== this.guard.probeGeneration) {
        void this.probeIpNow();
      }

      // Poll connections for traffic accounting & TUN direct leak kill
      stage = "连接列表读取";
      const connSnap = await this.mihomo.getConnections();
      stage = "连接巡检";
      await this.processConnections(connSnap.connections || [], currentMode);

      const reconnected = this.wasClashConnected === false;
      this.wasClashConnected = true;
      if (reconnected) {
        void this.probeIpNow();
      }

      // Alert if neither TUN nor local proxy is active (traffic bypasses proxy completely)
      if (process.env.CLAUDEBAN_NO_NOTIFY !== "1" && !configsRes.tun?.enable && now - this.lastNoProxyCheckAt > 10_000) {
        this.lastNoProxyCheckAt = now;
        try {
          const sysProxy = await getSystemProxyStatus(this.config.proxyPort, this.config.upstreamPort);
          if (!sysProxy.pointingToGate && !sysProxy.pointingToUpstream) {
            if (now - this.lastNoProxyAlertAt > 5 * 60_000) {
              this.lastNoProxyAlertAt = now;
              const noProxyMsg =
                "检测到 Clash Verge TUN 与系统代理均未开启，当前浏览或终端请求正直接联网，存在裸连 Claude 封号风险！";
              this.store.recordGuardEvent({
                ts: new Date().toISOString(),
                domain: "claude.ai",
                source: "watchdog_mode",
                action: "WARN",
                reasonCode: "NO_PROXY_ACTIVE",
                message: noProxyMsg,
                fixHint: "请在 Clash Verge 开启 TUN，或一键将系统代理接入 DevDock。",
                clashMode: currentMode,
                node: "DIRECT",
                exitIp: this.exitIpProber.getState().current?.ip || "",
                exitCountry: this.exitIpProber.getState().current?.countryCode || "",
                process: "system-proxy",
              });
              this.notifier.notify(
                "watchdog_proxy:inactive",
                "警告：当前网络未经过代理！",
                "TUN 与系统代理均未开启",
                noProxyMsg,
                true
              );
            }
          }
        } catch {
          // ignore system proxy probe error
        }
      }
    } catch (err) {
      const errMsg = (err as Error).message;
      const prev = this.guard.getClashSnapshot();
      this.guard.updateClashSnapshot({
        ...prev,
        connected: false,
        lastError: errMsg,
      });

      // Fail closed immediately. Clash may still be creating its Unix socket
      // during login, so rediscover it before declaring a lasting outage.
      if (retry && this.wasClashConnected !== false && stage !== "连接巡检" && stage !== "路由更新") {
        this.retryingController = true;
        try {
          await new Promise(resolve => setTimeout(resolve, 500));
          this.mihomo.refreshEndpoint();
          return await this.collectSnapshot(true, false);
        } finally {
          this.retryingController = false;
        }
      }
      const now = Date.now();
      if (this.wasClashConnected !== false || now - this.lastOfflineAlertAt > 5 * 60_000) {
        this.wasClashConnected = false;
        this.lastOfflineAlertAt = now;
        const offlineMsg =
          `Clash ${stage}失败，无法核验当前路由，受管访问已暂停。`;
        this.store.recordGuardEvent({
          ts: new Date().toISOString(),
          domain: "claude.ai",
          source: "watchdog_mode",
          action: "BLOCK",
          reasonCode: "CLASH_OFFLINE",
          message: offlineMsg,
          fixHint: "请立即启动 Clash Verge Rev 并确认处于 Rule 模式；开启系统代理接管后门禁会自动 0 字节拦截裸连。",
          clashMode: "offline",
          node: "DIRECT",
          exitIp: this.exitIpProber.getState().current?.ip || "",
          exitCountry: this.exitIpProber.getState().current?.countryCode || "",
          process: "clash-verge",
        });
        this.notifier.notify(
          "watchdog_clash:offline",
          "DevDock 路由核验失败",
          `Clash ${stage}失败`,
          offlineMsg,
          true
        );
      }

      // Try re-discovering socket on disconnect
      this.mihomo.refreshEndpoint();
    }
  }

  private async processConnections(connections: MihomoConnection[], currentMode: string): Promise<void> {
    const activeIds = new Set<string>();
    const hourBucket = formatHourBucket();

    for (const conn of connections) {
      activeIds.add(conn.id);

      const rawHost =
        conn.metadata?.host ||
        conn.metadata?.sniffHost ||
        (conn.rulePayload && conn.rulePayload.includes(".") ? conn.rulePayload : "") ||
        conn.metadata?.destinationIP ||
        "";
      const domain = normalizeHost(rawHost) || "(unknown)";
      const chains = Array.isArray(conn.chains) ? conn.chains : [];
      const node = chains[0] || "DIRECT";
      const proc = conn.metadata?.process || conn.metadata?.type || "(unknown)";
      const protectedMatch = matchProtectedDomain(domain, this.config.protectedDomains);
      const isClaude = Boolean(protectedMatch);

      // Accumulate traffic delta
      const prev = this.trackedConns.get(conn.id);
      let upDelta = 0;
      let downDelta = 0;
      let connInc = 0;

      if (!prev) {
        upDelta = Math.max(0, conn.upload || 0);
        downDelta = Math.max(0, conn.download || 0);
        connInc = 1;
      } else {
        upDelta = Math.max(0, (conn.upload || 0) - prev.upload);
        downDelta = Math.max(0, (conn.download || 0) - prev.download);
      }

      this.trackedConns.set(conn.id, {
        upload: conn.upload || 0,
        download: conn.download || 0,
        domain,
        node,
        process: proc,
        isClaude,
      });

      if (upDelta > 0 || downDelta > 0 || connInc > 0) {
        const key = `${hourBucket}|${domain}|${node}|${proc}`;
        const existing = this.pendingDeltas.get(key);
        if (existing) {
          existing.upBytes += upDelta;
          existing.downBytes += downDelta;
          existing.connIncrement += connInc;
        } else {
          this.pendingDeltas.set(key, {
            hourBucket,
            domain,
            node,
            process: proc,
            isClaude,
            upBytes: upDelta,
            downBytes: downDelta,
            connIncrement: connInc,
          });
        }
      }

      const isDirectChain = chains.length === 0 || chains.some(c => normalizeType(c) === "DIRECT");
      if (isClaude && !isDirectChain && this.guard.evaluate(domain).action === "BLOCK") {
        // Retry on the next snapshot if the controller failed to close the flow.
        try { await this.mihomo.closeConnection(conn.id); } catch { /* connection may already be gone */ }
        continue;
      }

      // Check for TUN / direct leaks on protected Claude domains!

      if (isClaude && isDirectChain) {
        let killed = false;
        if (this.guard.paused || this.config.autoKillDirectLeaks) {
          try {
            await this.mihomo.closeConnection(conn.id);
            killed = true;
          } catch {
            // connection may already be closed
          }
        }

        // Deduplicate alerts, never suppress a retry while the flow is still present.
        if (this.reportedLeaks.has(conn.id)) continue;
        this.reportedLeaks.add(conn.id);
        const action = killed ? "KILL" : "WARN";
        const msg = `${killed ? "已请求断开" : "检测到"}直连泄漏连接：进程「${proc}」正通过 DIRECT 直连访问 ${domain}！`;
        const fix = `请将该进程的网络代理配置到 DevDock (127.0.0.1:${this.config.proxyPort})，并检查 Clash Verge 规则确保 ${protectedMatch?.domain || domain} 走合规节点。`;

        this.store.recordGuardEvent({
          ts: new Date().toISOString(),
          domain,
          source: "watchdog_tun",
          action,
          reasonCode: "TUN_DIRECT_LEAK",
          message: msg,
          fixHint: fix,
          clashMode: currentMode,
          node: "DIRECT",
          exitIp: this.exitIpProber.getState().current?.ip || "",
          exitCountry: this.exitIpProber.getState().current?.countryCode || "",
          process: proc,
        });

        this.notifier.notify(
          `watchdog_tun:${domain}:${proc}`,
          "检测到 Claude 直连风险",
          `${proc} -> ${domain}`,
          msg,
          true
        );
      }
    }

    // Clean up closed connections
    for (const id of this.trackedConns.keys()) {
      if (!activeIds.has(id)) {
        this.trackedConns.delete(id);
        this.reportedLeaks.delete(id);
      }
    }
  }
}
