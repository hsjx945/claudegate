import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureDataDir, getDataDir } from "./config.js";

const execFileAsync = promisify(execFile);

export interface SystemProxyStatus {
  platform: string;
  activeService: string | null;
  httpEnabled: boolean;
  httpHost: string;
  httpPort: number;
  httpsEnabled: boolean;
  httpsHost: string;
  httpsPort: number;
  socksEnabled: boolean;
  socksHost: string;
  socksPort: number;
  pointingToGate: boolean;
  pointingToUpstream: boolean;
  managedByGate: boolean;
  autoConfig?: boolean;
}

interface SavedProxyBackup {
  winInet?: { enabled: boolean; server: string; override: string };
  service: string;
  httpEnabled: boolean;
  httpHost: string;
  httpPort: number;
  httpsEnabled: boolean;
  httpsHost: string;
  httpsPort: number;
  socksEnabled: boolean;
  socksHost: string;
  socksPort: number;
}

function getBackupPath(): string {
  return path.join(getDataDir(), "prev-proxy.json");
}

function parseScutilProxy(stdout: string): Omit<
  SystemProxyStatus,
  "platform" | "activeService" | "pointingToGate" | "pointingToUpstream" | "managedByGate"
> {
  const getVal = (key: string): string => {
    const m = stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };
  return {
    httpEnabled: getVal("HTTPEnable") === "1",
    httpHost: getVal("HTTPProxy"),
    httpPort: Number(getVal("HTTPPort") || 0),
    httpsEnabled: getVal("HTTPSEnable") === "1",
    httpsHost: getVal("HTTPSProxy"),
    httpsPort: Number(getVal("HTTPSPort") || 0),
    socksEnabled: getVal("SOCKSEnable") === "1",
    socksHost: getVal("SOCKSProxy"),
    socksPort: Number(getVal("SOCKSPort") || 0),
  };
}

export async function detectActiveNetworkService(): Promise<string | null> {
  if (process.platform !== "darwin") return null;

  let defaultIface = "";
  try {
    const { stdout } = await execFileAsync("route", ["-n", "get", "default"], { timeout: 2000 });
    const m = stdout.match(/interface:\s*(\S+)/);
    if (m) defaultIface = m[1];
  } catch {
    // ignore
  }

  try {
    const { stdout } = await execFileAsync("networksetup", ["-listnetworkserviceorder"], {
      timeout: 2000,
    });
    const lines = stdout.split("\n");
    let currentService: string | null = null;
    const services: Array<{ name: string; device: string }> = [];

    for (const line of lines) {
      const svcMatch = line.match(/^\(\d+\)\s+(.+)$/);
      if (svcMatch) {
        currentService = svcMatch[1].trim();
        continue;
      }
      const devMatch = line.match(/Device:\s*([^)]+)\)/);
      if (devMatch && currentService) {
        services.push({ name: currentService, device: devMatch[1].trim() });
        currentService = null;
      }
    }

    if (defaultIface) {
      const matched = services.find((s) => s.device === defaultIface);
      if (matched) return matched.name;
    }

    const wifi = services.find((s) => /wi-?fi/i.test(s.name));
    if (wifi) return wifi.name;

    return services[0]?.name || null;
  } catch {
    return null;
  }
}

const WIN_INET_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WIN_RUN_VALUE = "ClaudeGate";

function parseWinRegValue(stdout: string, valueName: string): string {
  const re = new RegExp(`^\\s*${valueName}\\s+REG_\\w+[ \\t]*(.*)$`, "mi");
  const m = stdout.match(re);
  return m ? m[1].trim() : "";
}

function parseWinHostPort(entry: string): { host: string; port: number } {
  const cleaned = entry.trim().replace(/^(https?|socks5?|socks):\/\//i, "");
  const lastColon = cleaned.lastIndexOf(":");
  if (lastColon <= 0) return { host: cleaned, port: 0 };
  const host = cleaned.slice(0, lastColon).trim();
  const port = Number(cleaned.slice(lastColon + 1).trim()) || 0;
  return { host, port };
}

function parseWinProxyServer(raw: string): {
  httpHost: string;
  httpPort: number;
  httpsHost: string;
  httpsPort: number;
  socksHost: string;
  socksPort: number;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { httpHost: "", httpPort: 0, httpsHost: "", httpsPort: 0, socksHost: "", socksPort: 0 };
  }
  if (!trimmed.includes("=")) {
    const hp = parseWinHostPort(trimmed);
    return {
      httpHost: hp.host,
      httpPort: hp.port,
      httpsHost: hp.host,
      httpsPort: hp.port,
      socksHost: hp.host,
      socksPort: hp.port,
    };
  }
  const map: Record<string, { host: string; port: number }> = {};
  for (const part of trimmed.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const proto = part.slice(0, eq).trim().toLowerCase();
    const target = parseWinHostPort(part.slice(eq + 1));
    map[proto] = target;
  }
  return {
    httpHost: map.http?.host || "",
    httpPort: map.http?.port || 0,
    httpsHost: map.https?.host || map.http?.host || "",
    httpsPort: map.https?.port || map.http?.port || 0,
    socksHost: map.socks?.host || "",
    socksPort: map.socks?.port || 0,
  };
}

export function parseWinInetBackup(stdout: string) {
  const flag = parseWinRegValue(stdout, "ProxyEnable");
  if (!/^(?:0x)?[01]$/.test(flag)) throw new Error("无法确认 WinINet 开关，未修改系统代理");
  const server = parseWinRegValue(stdout, "ProxyServer");
  if (server.includes("@")) throw new Error("不支持保存含凭据的代理地址");
  return { enabled: Number(flag) === 1, server, override: parseWinRegValue(stdout, "ProxyOverride") };
}

async function refreshWinInetSettings(): Promise<void> {
  if (process.platform !== "win32") return;
  const ps =
    '$sig = \'[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int opt, IntPtr buf, int len);\';' +
    '$t = Add-Type -MemberDefinition $sig -Name WinInetRefresh -Namespace DevDock -PassThru;' +
    '$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null;' +
    '$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null;';
  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
    { timeout: 4000, windowsHide: true }
  ).catch(() => {});
}

export async function getSystemProxyStatus(
  gatePort: number,
  upstreamPort: number
): Promise<SystemProxyStatus> {
  if (process.platform === "win32") {
    let stdout = "";
    try {
      const res = await execFileAsync("reg", ["query", WIN_INET_KEY], {
        timeout: 2500,
        windowsHide: true,
      });
      stdout = res.stdout || "";
    } catch {
      stdout = "";
    }
    const enableRaw = parseWinRegValue(stdout, "ProxyEnable");
    const enabled = enableRaw === "0x1" || enableRaw === "1";
    const serverRaw = parseWinRegValue(stdout, "ProxyServer");
    const parsed = parseWinProxyServer(serverRaw);
    const isLocal = (h: string) => h === "127.0.0.1" || h === "localhost";
    const pointingToGate =
      enabled &&
      isLocal(parsed.httpHost) &&
      isLocal(parsed.httpsHost) &&
      parsed.httpPort === gatePort &&
      parsed.httpsPort === gatePort;
    const pointingToUpstream =
      enabled &&
      isLocal(parsed.httpHost) &&
      isLocal(parsed.httpsHost) &&
      parsed.httpPort === upstreamPort &&
      parsed.httpsPort === upstreamPort;

    return {
      platform: process.platform,
      activeService: "Windows WinINet",
      httpEnabled: enabled && Boolean(parsed.httpHost),
      httpHost: parsed.httpHost,
      httpPort: parsed.httpPort,
      httpsEnabled: enabled && Boolean(parsed.httpsHost),
      httpsHost: parsed.httpsHost,
      httpsPort: parsed.httpsPort,
      socksEnabled: enabled && Boolean(parsed.socksHost),
      socksHost: parsed.socksHost,
      socksPort: parsed.socksPort,
      pointingToGate,
      pointingToUpstream,
      managedByGate: fs.existsSync(getBackupPath()),
    };
  }

  if (process.platform !== "darwin") {
    return {
      platform: process.platform,
      activeService: null,
      httpEnabled: false,
      httpHost: "",
      httpPort: 0,
      httpsEnabled: false,
      httpsHost: "",
      httpsPort: 0,
      socksEnabled: false,
      socksHost: "",
      socksPort: 0,
      pointingToGate: false,
      pointingToUpstream: false,
      managedByGate: fs.existsSync(getBackupPath()),
    };
  }

  const [scutilRes, activeService] = await Promise.all([
    execFileAsync("scutil", ["--proxy"], { timeout: 2000 }).catch(() => ({ stdout: "" })),
    detectActiveNetworkService(),
  ]);

  const parsed = parseScutilProxy(scutilRes.stdout || "");
  const isLocal = (h: string) => h === "127.0.0.1" || h === "localhost";
  const pointingToGate =
    parsed.httpEnabled &&
    parsed.httpsEnabled &&
    isLocal(parsed.httpHost) &&
    isLocal(parsed.httpsHost) &&
    parsed.httpPort === gatePort &&
    parsed.httpsPort === gatePort &&
    parsed.socksEnabled && isLocal(parsed.socksHost) && parsed.socksPort === gatePort &&
    !/ProxyAuto(?:Config|Discovery)Enable\s*:\s*1/.test(scutilRes.stdout);

  const pointingToUpstream =
    parsed.httpEnabled &&
    parsed.httpsEnabled &&
    isLocal(parsed.httpHost) &&
    isLocal(parsed.httpsHost) &&
    parsed.httpPort === upstreamPort &&
    parsed.httpsPort === upstreamPort;

  return {
    platform: process.platform,
    activeService,
    ...parsed,
    autoConfig: /ProxyAuto(?:Config|Discovery)Enable\s*:\s*1/.test(scutilRes.stdout),
    pointingToGate,
    pointingToUpstream,
    managedByGate: fs.existsSync(getBackupPath()),
  };
}

// Avoid racing a deliberate restore against recovery after a Clash restart.
let proxyQueue = Promise.resolve();
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const result = proxyQueue.then(work);
  proxyQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function enableGateSystemProxy(gatePort: number, upstreamPort: number) {
  return serialize(() => applyProxy(gatePort, upstreamPort));
}

export function restoreSystemProxy(gatePort: number, upstreamPort: number) {
  return serialize(() => restoreProxy(gatePort, upstreamPort));
}

export function mayReclaim(status: SystemProxyStatus, service: string, gate: number, upstream: number) {
  if (status.platform !== "darwin" || !status.managedByGate || status.activeService !== service ||
      status.pointingToGate || status.autoConfig) return false;
  return (["http", "https", "socks"] as const).every(protocol => {
    const host = status[`${protocol}Host`];
    const port = status[`${protocol}Port`];
    return !status[`${protocol}Enabled`] || (["localhost","127.0.0.1"].includes(host) &&
      (port === gate || port === upstream));
  });
}

export function reclaimManagedProxy(gatePort: number, upstreamPort: number) {
  return serialize(async () => {
    if (process.platform !== "darwin") return false;
    const backup = readProxyBackup(getBackupPath());
    if (!backup) return false;
    const status = await getSystemProxyStatus(gatePort,upstreamPort);
    if (!mayReclaim(status,backup.service,gatePort,upstreamPort)) return false;
    await applyProxy(gatePort,upstreamPort);
    return true;
  });
}

async function applyProxy(
  gatePort: number,
  upstreamPort: number
): Promise<SystemProxyStatus> {
  if (process.platform === "win32") {
    const current = await getSystemProxyStatus(gatePort, upstreamPort);
    const backupPath = getBackupPath();
    if (!readProxyBackup(backupPath) && !current.pointingToGate) {
      ensureDataDir();
      const { stdout } = await execFileAsync("reg", ["query", WIN_INET_KEY], {
        timeout: 2500, windowsHide: true,
      });
      const backup: SavedProxyBackup = {
        winInet: parseWinInetBackup(stdout),
        service: "Windows WinINet",
        httpEnabled: current.httpEnabled,
        httpHost: current.httpHost,
        httpPort: current.httpPort,
        httpsEnabled: current.httpsEnabled,
        httpsHost: current.httpsHost,
        httpsPort: current.httpsPort,
        socksEnabled: current.socksEnabled,
        socksHost: current.socksHost,
        socksPort: current.socksPort,
      };
      fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), { mode: 0o600, flag: "wx" });
    }

    await execFileAsync(
      "reg",
      ["add", WIN_INET_KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"],
      { timeout: 2500, windowsHide: true }
    );
    await execFileAsync(
      "reg",
      ["add", WIN_INET_KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", `127.0.0.1:${gatePort}`, "/f"],
      { timeout: 2500, windowsHide: true }
    );
    await execFileAsync(
      "reg",
      [
        "add",
        WIN_INET_KEY,
        "/v",
        "ProxyOverride",
        "/t",
        "REG_SZ",
        "/d",
        "localhost;127.*;10.*;172.16.*;192.168.*;<local>",
        "/f",
      ],
      { timeout: 2500, windowsHide: true }
    );
    await refreshWinInetSettings();
    return getSystemProxyStatus(gatePort, upstreamPort);
  }

  if (process.platform !== "darwin") {
    throw new Error("System proxy automation is only supported on macOS and Windows.");
  }
  const current = await getSystemProxyStatus(gatePort, upstreamPort);
  if (!current.activeService) {
    throw new Error("未检测到活跃的 macOS 网络服务（如 Wi-Fi），无法设置系统代理。");
  }

  const backupPath = getBackupPath();
  const previous = readProxyBackup(backupPath);
  if (current.autoConfig || (previous && previous.service !== current.activeService)) {
    throw new Error("检测到自动代理或网络服务变化，未覆盖现有设置。");
  }
  if (!previous && !current.pointingToGate) {
    ensureDataDir();
    const backup: SavedProxyBackup = {
      service: current.activeService,
      httpEnabled: current.httpEnabled,
      httpHost: current.httpHost,
      httpPort: current.httpPort,
      httpsEnabled: current.httpsEnabled,
      httpsHost: current.httpsHost,
      httpsPort: current.httpsPort,
      socksEnabled: current.socksEnabled,
      socksHost: current.socksHost,
      socksPort: current.socksPort,
    };
    fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), { mode: 0o600, flag: "wx" });
  }

  const svc = current.activeService;
  await execFileAsync("networksetup", ["-setwebproxy", svc, "127.0.0.1", String(gatePort)]);
  await execFileAsync("networksetup", ["-setsecurewebproxy", svc, "127.0.0.1", String(gatePort)]);
  await execFileAsync("networksetup", ["-setsocksfirewallproxy", svc, "127.0.0.1", String(gatePort)]);
  await execFileAsync("networksetup", ["-setwebproxystate", svc, "on"]);
  await execFileAsync("networksetup", ["-setsecurewebproxystate", svc, "on"]);
  await execFileAsync("networksetup", ["-setsocksfirewallproxystate", svc, "on"]);

  const updated = await getSystemProxyStatus(gatePort,upstreamPort);
  if (!updated.pointingToGate) throw new Error("系统代理未完整接管，请检查网络服务和代理工具。");
  return updated;
}

function readProxyBackup(file: string): SavedProxyBackup | null {
  if (!fs.existsSync(file)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof value?.service !== "string" || !value.service.trim()) throw new Error();
    if (value.winInet !== undefined) {
      const { enabled, server, override } = value.winInet;
      if (typeof enabled !== "boolean" || typeof server !== "string" || typeof override !== "string" ||
          server.includes("@")) throw new Error();
      return value;
    }
    for (const type of ["http", "https", "socks"]) {
      const enabled = value[type + "Enabled"];
      const host = value[type + "Host"];
      const port = value[type + "Port"];
      if (typeof enabled !== "boolean" || typeof host !== "string" || !Number.isInteger(port) ||
          (enabled && (!host || port < 1 || port > 65535))) throw new Error();
    }
    return value;
  } catch {
    throw new Error("系统代理备份损坏或无法读取，已保留备份并停止恢复");
  }
}

async function restoreProxy(
  gatePort: number,
  upstreamPort: number
): Promise<SystemProxyStatus> {
  if (process.platform === "win32") {
    const backupPath = getBackupPath();
    const backup = readProxyBackup(backupPath);

    if (backup?.winInet) {
      const { enabled, server, override } = backup.winInet;
      for (const [key, type, data] of [
        ["ProxyServer", "REG_SZ", server], ["ProxyOverride", "REG_SZ", override],
        ["ProxyEnable", "REG_DWORD", enabled ? "1" : "0"],
      ]) {
        await execFileAsync("reg", ["add", WIN_INET_KEY, "/v", key, "/t", type, "/d", data, "/f"],
          { timeout: 2500, windowsHide: true });
      }
      fs.unlinkSync(backupPath);
    } else if (backup) {
      await execFileAsync(
        "reg",
        [
          "add",
          WIN_INET_KEY,
          "/v",
          "ProxyEnable",
          "/t",
          "REG_DWORD",
          "/d",
          backup.httpEnabled ? "1" : "0",
          "/f",
        ],
        { timeout: 2500, windowsHide: true }
      );
      if (backup.httpHost && backup.httpPort) {
        await execFileAsync(
          "reg",
          [
            "add",
            WIN_INET_KEY,
            "/v",
            "ProxyServer",
            "/t",
            "REG_SZ",
            "/d",
            `${backup.httpHost}:${backup.httpPort}`,
            "/f",
          ],
          { timeout: 2500, windowsHide: true }
        );
      }
      fs.unlinkSync(backupPath);
    } else {
      await execFileAsync(
        "reg",
        ["add", WIN_INET_KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"],
        { timeout: 2500, windowsHide: true }
      );
      await execFileAsync(
        "reg",
        ["add", WIN_INET_KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", `127.0.0.1:${upstreamPort}`, "/f"],
        { timeout: 2500, windowsHide: true }
      );
    }
    await refreshWinInetSettings();
    return getSystemProxyStatus(gatePort, upstreamPort);
  }

  if (process.platform !== "darwin") {
    return getSystemProxyStatus(gatePort, upstreamPort);
  }
  const backupPath = getBackupPath();
  const backup = readProxyBackup(backupPath);

  const svc = backup?.service || (await detectActiveNetworkService());
  if (svc) {
    if (backup && backup.httpEnabled && backup.httpHost && backup.httpPort) {
      await execFileAsync("networksetup", ["-setwebproxy", svc, backup.httpHost, String(backup.httpPort)]);
      await execFileAsync("networksetup", ["-setwebproxystate", svc, "on"]);
    } else if (!backup) {
      await execFileAsync("networksetup", ["-setwebproxy", svc, "127.0.0.1", String(upstreamPort)]);
      await execFileAsync("networksetup", ["-setwebproxystate", svc, "on"]);
    } else {
      await execFileAsync("networksetup", ["-setwebproxystate", svc, "off"]);
    }

    if (backup && backup.httpsEnabled && backup.httpsHost && backup.httpsPort) {
      await execFileAsync("networksetup", [
        "-setsecurewebproxy",
        svc,
        backup.httpsHost,
        String(backup.httpsPort),
      ]);
      await execFileAsync("networksetup", ["-setsecurewebproxystate", svc, "on"]);
    } else if (!backup) {
      await execFileAsync("networksetup", [
        "-setsecurewebproxy",
        svc,
        "127.0.0.1",
        String(upstreamPort),
      ]);
      await execFileAsync("networksetup", ["-setsecurewebproxystate", svc, "on"]);
    } else {
      await execFileAsync("networksetup", ["-setsecurewebproxystate", svc, "off"]);
    }

    if (backup && backup.socksEnabled && backup.socksHost && backup.socksPort) {
      await execFileAsync("networksetup", [
        "-setsocksfirewallproxy",
        svc,
        backup.socksHost,
        String(backup.socksPort),
      ]);
      await execFileAsync("networksetup", ["-setsocksfirewallproxystate", svc, "on"]);
    } else if (!backup) {
      await execFileAsync("networksetup", [
        "-setsocksfirewallproxy",
        svc,
        "127.0.0.1",
        String(upstreamPort),
      ]);
      await execFileAsync("networksetup", ["-setsocksfirewallproxystate", svc, "on"]);
    } else {
      await execFileAsync("networksetup", ["-setsocksfirewallproxystate", svc, "off"]);
    }
  }

  if (fs.existsSync(backupPath)) {
    fs.unlinkSync(backupPath);
  }
  return getSystemProxyStatus(gatePort, upstreamPort);
}

export function hasManagedProxyBackup(): boolean {
  return fs.existsSync(getBackupPath());
}

const LAUNCH_AGENT_LABEL = "com.claudeban.claudegate";

export function getLaunchAtLoginPath(): string {
  const custom = process.env.CLAUDEBAN_LAUNCH_AGENT_PATH;
  if (custom && custom.trim()) {
    return path.resolve(custom.trim());
  }
  return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

export function getLaunchAtLoginStatus(): boolean {
  if (process.env.CLAUDEBAN_LAUNCH_AGENT_PATH?.trim()) {
    return fs.existsSync(getLaunchAtLoginPath());
  }
  if (process.platform === "win32") {
    try {
      const out = execFileSync("reg", ["query", WIN_RUN_KEY, "/v", WIN_RUN_VALUE], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return out.includes(WIN_RUN_VALUE);
    } catch {
      return false;
    }
  }
  if (process.platform !== "darwin") return false;
  return fs.existsSync(getLaunchAtLoginPath());
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function setLaunchAtLogin(enable: boolean): boolean {
  if (process.env.CLAUDEBAN_LAUNCH_AGENT_PATH?.trim()) {
    const markerPath = getLaunchAtLoginPath();
    if (!enable) {
      if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
      return false;
    }
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, "enabled\n", "utf8");
    return true;
  }

  if (process.platform === "win32") {
    if (!enable) {
      try {
        execFileSync("reg", ["delete", WIN_RUN_KEY, "/v", WIN_RUN_VALUE, "/f"], {
          timeout: 2000,
          windowsHide: true,
          stdio: "ignore",
        });
      } catch {
        // value may not exist
      }
      return false;
    }

    const appExec = process.env.CLAUDEGATE_APP_EXEC;
    const cmd = appExec
      ? `"${appExec}" --tray`
      : `"${process.execPath}" "${path.resolve(process.argv[1] || "dist/src/index.js")}" start`;
    execFileSync("reg", ["add", WIN_RUN_KEY, "/v", WIN_RUN_VALUE, "/t", "REG_SZ", "/d", cmd, "/f"], {
      timeout: 2000,
      windowsHide: true,
      stdio: "ignore",
    });
    return true;
  }

  if (process.platform !== "darwin") return false;
  const plistPath = getLaunchAtLoginPath();

  if (!enable) {
    if (fs.existsSync(plistPath)) {
      fs.unlinkSync(plistPath);
    }
    return false;
  }

  const execPath =
    process.env.CLAUDEGATE_APP_EXEC || "/Applications/DevDock.app/Contents/MacOS/DevDock";
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(execPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
  fs.writeFileSync(plistPath, plistXml, "utf8");
  return true;
}
