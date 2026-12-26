import net from "node:net";
import { httpsRequestViaConnectProxy } from "./connect-probe.js";
import type { AppConfig } from "./config.js";
import type { MihomoConfigs, MihomoProxy, MihomoRule } from "./mihomo.js";
import { evaluateDomainRouting } from "./rules-engine.js";

export type ExitProbeTarget = "cloudflare.com" | "www.cloudflare.com";

export interface ExitProbeRoutingContext {
  connected: boolean;
  configs: MihomoConfigs | null;
  proxies: Record<string, MihomoProxy>;
  rules: MihomoRule[];
}

export interface ExitIpInfo {
  ip: string;
  countryCode: string;
  country: string;
  regionName?: string;
  city?: string;
  isp?: string;
  asn?: string;
  checkedAt: string;
  source: string;
}

export type ProbeFn = () => Promise<ExitIpInfo>;

export interface ExitIpState {
  current: ExitIpInfo | null;
  previous: ExitIpInfo | null;
  countryJumped: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
}

const BANNED_NODE_NAME_PATTERNS: Array<{ pattern: RegExp; code: string; label: string }> = [
  { pattern: /(^|[^a-zA-Z])(HK|Hong\s*Kong)([^a-zA-Z]|$)|香港/i, code: "HK", label: "香港" },
  { pattern: /(^|[^a-zA-Z])(CN|China)([^a-zA-Z]|$)|中国|内地|大陆/i, code: "CN", label: "中国大陆" },
  { pattern: /(^|[^a-zA-Z])(MO|Macau|Macao)([^a-zA-Z]|$)|澳门/i, code: "MO", label: "澳门" },
  { pattern: /(^|[^a-zA-Z])(RU|Russia)([^a-zA-Z]|$)|俄罗斯/i, code: "RU", label: "俄罗斯" },
];

export function detectBannedRegionHintInNodeName(nodeName: string): { code: string; label: string } | null {
  for (const item of BANNED_NODE_NAME_PATTERNS) {
    if (item.pattern.test(nodeName)) {
      return { code: item.code, label: item.label };
    }
  }
  return null;
}

export function selectExitProbeTargets(routing?: ExitProbeRoutingContext | null): ExitProbeTarget[] {
  // Never contact a protected service to determine whether it is safe to contact it.
  const targets: ExitProbeTarget[] = ["cloudflare.com", "www.cloudflare.com"];
  if (!routing) return targets;
  if (!routing.connected || !routing.configs) return [];
  const mode = String(routing.configs.mode || "rule").toLowerCase();
  const resolve = (host: string) => evaluateDomainRouting(host, mode, routing.rules, routing.proxies);
  const primary = resolve("claude.ai");
  if (!primary.leafNode || primary.isDirect || primary.isReject) return [];
  return targets.filter(host => {
    const route = resolve(host);
    return !route.isDirect && !route.isReject && route.leafNode === primary.leafNode;
  });
}

async function probeCloudflareTrace(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  sourceLabel: string,
  timeoutMs = 8000
): Promise<ExitIpInfo> {
  const { statusCode, body:trace } = await httpsRequestViaConnectProxy(
    proxyHost, proxyPort, targetHost, "/cdn-cgi/trace", "GET", timeoutMs
  );
  if (statusCode !== 200) throw new Error(`Trace HTTP ${statusCode}`);
  const map: Record<string, string> = {};
  for (const line of trace.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  if (!net.isIP(map.ip) || !/^[A-Z]{2}$/.test(map.loc ?? "")) {
    throw new Error(`${sourceLabel} returned incomplete IP/loc data`);
  }
  return {
    ip: map.ip,
    countryCode: map.loc.toUpperCase(),
    country: map.loc.toUpperCase(),
    checkedAt: new Date().toISOString(),
    source: sourceLabel,
  };
}

export async function defaultProbeExitIpViaProxy(
  proxyHost: string,
  proxyPort: number,
  routing?: ExitProbeRoutingContext | null
): Promise<ExitIpInfo> {
  const targets = selectExitProbeTargets(routing);
  if (targets.length === 0) {
    throw new Error("找不到与 Claude 同节点的 HTTPS 探测路径，请检查 Clash 连接与分流规则");
  }
  let lastError: Error | null = null;
  for (const host of targets) {
    try {
      return await probeCloudflareTrace(proxyHost, proxyPort, host, "cloudflare-trace");
    } catch (err) {
      lastError = err as Error;
    }
  }
  throw lastError || new Error("Exit IP probe failed");
}

export class ExitIpProber {
  private config: AppConfig;
  private probeFn?: ProbeFn;
  private state: ExitIpState = {
    current: null,
    previous: null,
    countryJumped: false,
    lastCheckedAt: null,
    lastError: null,
  };
  private probingPromise: Promise<ExitIpState> | null = null;

  constructor(config: AppConfig, customProbeFn?: ProbeFn) {
    this.config = config;
    this.probeFn = customProbeFn;
  }

  updateConfig(config: AppConfig): void {
    this.config = config;
  }

  getState(): ExitIpState {
    return { ...this.state };
  }

  clearCountryJump(): void {
    this.state.countryJumped = false;
  }

  async probeNow(routing?: ExitProbeRoutingContext | null, isCurrent = () => true): Promise<ExitIpState> {
    if (this.probingPromise) {
      return this.probingPromise;
    }

    this.probingPromise = (async () => {
      try {
        const info = this.probeFn
          ? await this.probeFn()
          : await defaultProbeExitIpViaProxy(this.config.upstreamHost, this.config.upstreamPort, routing);

        if (!isCurrent()) return this.getState();
        const prev = this.state.current;
        const banned = new Set(this.config.bannedCountries.map((c) => c.toUpperCase()));
        let jumped = false;
        if (
          prev &&
          prev.countryCode &&
          info.countryCode &&
          prev.countryCode !== info.countryCode &&
          !banned.has(prev.countryCode.toUpperCase()) &&
          !banned.has(info.countryCode.toUpperCase())
        ) {
          jumped = true;
        }
        this.state = {
          current: info,
          previous: prev,
          countryJumped: jumped,
          lastCheckedAt: new Date().toISOString(),
          lastError: null,
        };
      } catch (err) {
        if (!isCurrent()) return this.getState();
        this.state = {
          ...this.state,
          lastCheckedAt: new Date().toISOString(),
          lastError: (err as Error).message,
        };
      }
      return this.getState();
    })().finally(() => { this.probingPromise = null; });

    return this.probingPromise;
  }
}
