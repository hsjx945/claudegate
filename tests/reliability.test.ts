import { once } from "node:events";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultConfig } from "../src/config.js";
import { Store, formatHourBucket } from "../src/db.js";
import { mayReclaim, parseWinInetBackup } from "../src/macos-proxy.js";
import { ExitIpProber } from "../src/exit-ip.js";
import { GuardEngine } from "../src/guard.js";
import { MihomoClient } from "../src/mihomo.js";
import { MacNotifier } from "../src/notifier.js";
import { Watchdog } from "../src/watchdog.js";

test("WinINet backup keeps distinct proxy protocols and exclusions", () => {
  const server = "http=localhost:8000;https=localhost:9000;socks=localhost:1080";
  const raw = "  ProxyEnable    REG_DWORD    0x1\r\n  ProxyServer REG_SZ   " + server;
  assert.deepEqual(parseWinInetBackup(raw + "\r\n  ProxyOverride REG_SZ   localhost;<local>"),
    {enabled:true, server, override:"localhost;<local>"});
  assert.equal(parseWinInetBackup("ProxyOverride REG_SZ    \r\n" + raw).override, "");
  assert.throws(() => parseWinInetBackup(""));
});

test("hourly range includes the current hour exactly once", () => {
  const store = new Store(":memory:");
  try {
    store.recordTrafficDeltas([0, 1, 2].map(offset => ({
      hourBucket:formatHourBucket(new Date(Date.now() - offset * 3600000)),
      domain:"example.com", node:"test", process:"fixture", isClaude:false,
      upBytes:1, downBytes:1, connIncrement:1
    })));
    assert.equal(store.getStats(2).totalUpBytes, 2);
    assert.equal(store.getStats(1).totalUpBytes, 1);
  } finally { store.close(); }
});

test("watchdog joins an in-flight poll and queues a forced rules refresh", async () => {
  const config = getDefaultConfig();
  const store = new Store(":memory:");
  const client = new MihomoClient(config, {kind:"tcp",baseUrl:"http://127.0.0.1:1"});
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let polls = 0, rules = 0;
  client.getVersion = async () => { polls++; await barrier; return {version:"fixture"}; };
  client.getConfigs = async () => ({mode:"rule",tun:{enable:true}});
  client.getProxies = async () => ({});
  client.getRules = async () => { rules++; return [{type:"Match",payload:"",proxy:"DIRECT",index:0}]; };
  client.getConnections = async () => ({connections:[], uploadTotal:0, downloadTotal:0});
  const watcher = new Watchdog(config,client,new ExitIpProber(config),new GuardEngine(config),store,new MacNotifier(false));
  try {
    const first = watcher.syncOnce();
    let finished = false;
    const second = watcher.syncOnce().then(() => { finished = true; });
    const forced = watcher.syncOnce(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    release();
    await Promise.all([first,second,forced]);
    assert.equal(polls, 2);
    assert.equal(rules, 2);
  } finally { release(); watcher.stop(); store.close(); }
});

test("managed macOS proxy recovery respects other services, PAC, external proxies and explicit restore", () => {
  const status = {platform:"darwin",activeService:"Wi-Fi",managedByGate:true,pointingToGate:false,
    httpHost:"127.0.0.1",httpEnabled:true,httpPort:7897,
    httpsHost:"127.0.0.1",httpsEnabled:true,httpsPort:7897,
    socksHost:"localhost",socksEnabled:true,socksPort:7897,pointingToUpstream:true};
  assert.equal(mayReclaim(status,"Wi-Fi",17890,7897),true);
  for (const overrides of [{activeService:"USB"},{managedByGate:false},{socksPort:8081},
    {httpsHost:"external.invalid"},{autoConfig:true},{pointingToGate:true}]) {
    assert.equal(mayReclaim({...status,...overrides},"Wi-Fi",17890,7897),false);
  }
});

test("controller disconnect after headers releases the poll and a fresh request succeeds", {timeout:8000}, async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    if (++requests === 1) {
      res.writeHead(200, {"Content-Length":100});
      res.write("{", () => res.destroy());
    } else if (requests === 2) {
      res.writeHead(500);
      res.end("fixture body");
    } else res.end('{"version":"ok"}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new MihomoClient(getDefaultConfig(), {kind:"tcp",baseUrl:`http://127.0.0.1:${address.port}`});
    await assert.rejects(client.getVersion(), /aborted|reset|premature|incomplete/i);
    await assert.rejects(client.getVersion(), {message:"Mihomo HTTP 500 on GET /version"});
    assert.equal((await client.getVersion()).version, "ok");
  } finally { server.close(); }
});

test("closing the tray pipe during startup gracefully stops its own engine", { timeout: 10000 }, async t => {
  const { spawn } = await import("node:child_process");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "devdock-tray-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    dashboardPort: 0, proxyPort: 0, notificationsEnabled: false,
  }));
  // Keep startup pending without any OS or external network probes.
  const script = `
    import { Watchdog } from "./dist/src/watchdog.js";
    Watchdog.prototype.start = () => new Promise(() => {});
    await import("./dist/src/index.js");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, HOME: home, CLAUDEBAN_DATA_DIR: home, CLAUDEGATE_TRAY_PIPE: "1" },
    timeout: 6000,
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const closed = once(child, "close");
  child.stdin.end();
  const [code] = await closed;
  assert.equal(code, 0);
  assert.match(output, /tray/);
});
