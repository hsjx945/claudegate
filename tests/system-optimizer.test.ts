import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDefaultConfig, loadConfig } from "../src/config.js";
import { DashboardServer } from "../src/dashboard-server.js";
import { Store } from "../src/db.js";
import { ExitIpProber } from "../src/exit-ip.js";
import { GuardEngine } from "../src/guard.js";
import { MihomoClient } from "../src/mihomo.js";
import { MacNotifier } from "../src/notifier.js";
import { GateProxyServer } from "../src/proxy-server.js";
import {
  cleanSafeCaches,
  scanSafeCaches,
  parseGroupedProcesses,
  parseVmStat,
  quitTargetApp,
} from "../src/system-optimizer.js";
import { Watchdog } from "../src/watchdog.js";

test("parseVmStat parses Apple Silicon 16KB pages and pressure levels", () => {
  const vmSample = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               100000.
Pages active:                            1500000.
Pages inactive:                           500000.
Pages speculative:                         20000.
Pages wired down:                         600000.
Pages purgeable:                           30000.
File-backed pages:                        400000.
Pages occupied by compressor:            1400000.
`;
  const totalBytes = 64 * 1024 * 1024 * 1024;
  const swapSample = "vm.swapusage: total = 6144.00M  used = 4608.00M  free = 1536.00M  (encrypted)";
  const stats = parseVmStat(vmSample, totalBytes, swapSample);

  assert.equal(stats.activeBytes, 1500000 * 16384);
  assert.equal(stats.wiredBytes, 600000 * 16384);
  assert.equal(stats.compressedBytes, 1400000 * 16384);
  assert.equal(stats.usedBytes, (1500000 + 600000 + 1400000) * 16384);
  assert.equal(stats.swapUsedBytes, Math.round(4608 * 1024 * 1024));
  assert.equal(stats.pressureLevel, "critical");

  const normalStats = parseVmStat(
    `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 2000000.
Pages active: 500000.
Pages wired down: 200000.
Pages occupied by compressor: 50000.
`,
    totalBytes,
    "vm.swapusage: total = 1024.00M  used = 0.00M  free = 1024.00M"
  );
  assert.equal(normalStats.pressureLevel, "normal");
  assert.ok(normalStats.usedPercent < 25);
});

test("parseGroupedProcesses aggregates app bundles, marks protected, and sorts by RSS", () => {
  const psSample = `  PID  PPID    RSS  %CPU   ELAPSED COMM
10648     1 746368   4.0 47-00:24:38 /Applications/Tabbit.app/Contents/MacOS/Tabbit
10656 10648 125840  20.2 47-00:24:37 /Applications/Tabbit.app/Contents/Frameworks/Tabbit Helper.app/Contents/MacOS/Tabbit Helper
 8446     1 100000   1.2    01:00:00 /Applications/ClaudeGate.app/Contents/MacOS/ClaudeGate
  406     1 154480  40.8 66-00:32:46 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer
38148     1  79808   1.8 02-03:36:04 /Applications/淘宝桌面版.app/Contents/MacOS/淘宝桌面版
`;
  const grouped = parseGroupedProcesses(psSample);
  assert.equal(grouped[0].name, "Tabbit");
  assert.equal(grouped[0].processCount, 2);
  assert.equal(grouped[0].rssBytes, (746368 + 125840) * 1024);
  assert.equal(grouped[0].cpuPercent, 24.2);
  assert.equal(grouped[0].isGuiApp, true);
  assert.equal(grouped[0].isProtected, false);

  const cg = grouped.find((g) => g.name === "ClaudeGate");
  assert.ok(cg);
  assert.equal(cg.isProtected, true);

  const ws = grouped.find((g) => g.name === "WindowServer");
  assert.ok(ws);
  assert.equal(ws.isProtected, true);
  assert.equal(ws.isGuiApp, false);

  const tb = grouped.find((g) => g.name === "淘宝桌面版");
  assert.ok(tb);
  assert.equal(tb.isProtected, false);
});

test("quitTargetApp refuses protected apps and core PIDs", async () => {
  for (const name of ["DevDock", "ClaudeGate", "Finder", "WindowServer", "launchd"]) {
    const res = await quitTargetApp({ name, pids: [999999] });
    assert.equal(res.ok, false);
  }
  for (const pids of [[], [999999], [1, 999999], [process.pid, 999999]]) {
    assert.equal((await quitTargetApp({ name: "missing-test-process", pids, force: true })).ok, false);
  }
  const pid1 = await quitTargetApp({ name: "some-proc", pids: [1] });
  assert.equal(pid1.ok, false);

  const selfPid = await quitTargetApp({ name: "some-proc", pids: [process.pid] });
  assert.equal(selfPid.ok, false);
});

test("cleanSafeCaches rejects unknown cache category IDs", async () => {
  await assert.rejects(() => cleanSafeCaches(["system_root"]), /Unsupported cache category/);
});

test("Dashboard /api/system endpoints return overview, caches, and persist autoQuit", async () => {
  const prevHome = process.env.HOME;
  const prevDir = process.env.CLAUDEBAN_DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-sysopt-"));
  process.env.CLAUDEBAN_DATA_DIR = tmpDir;

  const cfg = getDefaultConfig();
  cfg.proxyPort = 0;
  cfg.dashboardPort = 0;
  const store = new Store(path.join(tmpDir, "test.db"));
  const mihomo = new MihomoClient(cfg, { kind: "tcp", baseUrl: "http://127.0.0.1:1" });
  const exitIpProber = new ExitIpProber(cfg, async () => ({
    ip: "198.51.100.1",
    countryCode: "JP",
    country: "Japan",
    isp: "Test",
    checkedAt: new Date().toISOString(),
    source: "mock",
  }));
  const guard = new GuardEngine(cfg);
  const notifier = new MacNotifier(false);
  const proxyServer = new GateProxyServer(cfg, guard, store, notifier);
  const watchdog = new Watchdog(cfg, mihomo, exitIpProber, guard, store, notifier);
  const dashboard = new DashboardServer({
    config: cfg,
    mihomo,
    guard,
    store,
    proxyServer,
    watchdog,
  });

  try {
    const port = await dashboard.start(0);
    const base = `http://127.0.0.1:${port}`;

    const config = await fetch(base + "/api/config");
    assert.equal(config.status, 200);
    assert.equal("mihomoSecret" in await config.json(), false);
    const json = { "Content-Type": "application/json" };
    const put = (body: string) => fetch(base + "/api/config", { method: "PUT", headers: json, body });
    for (const body of ["null", "{", "[]", '{"protectedDomains":[null]}', '{"upstreamPort":-1}', '{"proxyPort":7897}']) {
      assert.equal((await put(body)).status, 400);
    }
    const valid = await put('{"notificationsEnabled":false}');
    assert.equal(valid.status, 200);
    assert.equal("mihomoSecret" in await valid.json(), false);
    assert.equal((await fetch(base + "/api/actions/proxy", {method:"POST", headers:json, body:"{}"})).status, 400);
    assert.equal((await fetch(base + "/api/config", {headers:{Origin:"https://example.org"}})).status, 403);
    assert.equal((await fetch(base + "/api/system/quit-app", {method:"POST", body:"{}"})).status, 415);
    assert.equal((await fetch(base + "/", {headers:{Origin:base}})).status, 200);
    if (process.platform === "darwin") {
      const configFile = path.join(tmpDir, "config.json");
      assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
      fs.chmodSync(configFile, 0o644);
      assert.equal(loadConfig().notificationsEnabled, false);
      assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cg-home-"));
      try {
      process.env.HOME = fakeHome;
      assert.equal(os.homedir(), fakeHome);
      const log = path.join(fakeHome, "Library/Logs/sample.log");
      const trash = path.join(fakeHome, ".Trash/keep");
      for (const file of [log, trash]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "test");
      }
      const scan = await fetch(`${base}/api/system/caches`).then(r => r.json());
      assert.equal(scan.categories.find((c: { id: string }) => c.id === "user_logs").sizeBytes, 4);
      const cleaned = await fetch(`${base}/api/system/clean-caches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["user_logs"] }),
      }).then(r => r.json());
      assert.equal(cleaned.freedBytes, 4);
      assert.equal(fs.existsSync(log), false);
      assert.equal(fs.existsSync(trash), true);
      fs.rmdirSync(path.dirname(log));
      fs.symlinkSync(path.dirname(trash), path.dirname(log));
      await scanSafeCaches();
      const blocked = await cleanSafeCaches(["user_logs"]);
      assert.equal(blocked.ok, false);
      assert.equal(blocked.results[0].errors, 1);
      assert.equal(fs.existsSync(trash), true);
      fs.symlinkSync(fakeHome, path.join(fakeHome, ".npm"));
      fs.mkdirSync(path.join(fakeHome, "_cacache"));
      const keep = path.join(fakeHome, "_cacache", "keep");
      fs.writeFileSync(keep, "sample");
      await scanSafeCaches();
      assert.equal((await cleanSafeCaches(["dev_caches"])).ok, false);
      assert.equal(fs.existsSync(keep), true);
      } finally {
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    }

    const statusRes = await fetch(`${base}/api/status`).then((r) => r.json() as Promise<any>);
    assert.deepEqual(Object.keys(statusRes.clash.endpoint), ["kind"]);
    assert.equal((await fetch(base + "/api/events?limit=invalid")).status, 400);
    assert.equal(statusRes.autoQuit.enabled, false);
    assert.ok(Array.isArray(statusRes.autoQuit.excludeApps));

    const ovRes = await fetch(`${base}/api/system/overview`).then((r) => r.json() as Promise<any>);
    assert.ok(ovRes.memory.totalBytes > 0);
    assert.ok(Array.isArray(ovRes.cpu.loadAvg));
    assert.equal(ovRes.autoQuit.enabled, false);

    const putRes = await fetch(`${base}/api/system/auto-quit`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, excludeApps: ["Finder", "WeChat", "Tabbit"] }),
    }).then((r) => r.json() as Promise<any>);
    assert.equal(putRes.enabled, true);
    assert.deepEqual(putRes.excludeApps, ["Finder", "WeChat", "Tabbit"]);

    const getAq = await fetch(`${base}/api/system/auto-quit`).then((r) => r.json() as Promise<any>);
    assert.equal(getAq.enabled, true);
    assert.deepEqual(getAq.excludeApps, ["Finder", "WeChat", "Tabbit"]);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await dashboard.stop();
    await proxyServer.stop();
    store.close();
    if (prevDir === undefined) delete process.env.CLAUDEBAN_DATA_DIR;
    else process.env.CLAUDEBAN_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
