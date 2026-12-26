import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDefaultConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import { ExitIpProber, selectExitProbeTargets } from "../src/exit-ip.js";
import { GuardEngine } from "../src/guard.js";
import { MihomoClient, type MihomoProxy, type MihomoRule } from "../src/mihomo.js";
import { MacNotifier } from "../src/notifier.js";
import { Watchdog } from "../src/watchdog.js";

const baseProxies: Record<string, MihomoProxy> = {
  DIRECT: { name: "DIRECT", type: "Direct" },
  GLOBAL: { name: "GLOBAL", type: "Selector", now: "DIRECT", all: ["DIRECT", "Proxy"] },
  Proxy: { name: "Proxy", type: "Selector", now: "JP-01", all: ["JP-01", "US-01"] },
  Others: { name: "Others", type: "Selector", now: "Proxy", all: ["Proxy", "DIRECT"] },
  "JP-01": { name: "JP-01", type: "Trojan" },
};

const baseRules: MihomoRule[] = [
  { index: 0, type: "DomainSuffix", payload: "claude.ai", proxy: "Proxy" },
  { index: 1, type: "DomainSuffix", payload: "anthropic.com", proxy: "Proxy" },
  { index: 2, type: "DomainSuffix", payload: "stripe.com", proxy: "DIRECT" },
  { index: 3, type: "Match", payload: "", proxy: "Others" },
];

test("GuardEngine passes non-protected domains even when Clash is offline", () => {
  const guard = new GuardEngine(getDefaultConfig());
  const d = guard.evaluate("example.com");
  assert.equal(d.action, "ALLOW");
  assert.equal(d.isProtected, false);
});

test("GuardEngine blocks protected domains when Clash is offline", () => {
  const guard = new GuardEngine(getDefaultConfig());
  const d = guard.evaluate("claude.ai");
  assert.equal(d.action, "BLOCK");
  assert.equal(d.reasonCode, "CLASH_OFFLINE");
});

test("GuardEngine blocks when Clash is in direct mode", () => {
  const guard = new GuardEngine(getDefaultConfig());
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "direct" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  const d = guard.evaluate("claude.ai");
  assert.equal(d.action, "BLOCK");
  assert.equal(d.reasonCode, "CLASH_DIRECT_MODE");
});

test("GuardEngine blocks when Clash is in global mode with GLOBAL -> DIRECT", () => {
  const guard = new GuardEngine(getDefaultConfig());
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "global" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  const d = guard.evaluate("api.anthropic.com");
  assert.equal(d.action, "BLOCK");
  assert.equal(d.reasonCode, "CLASH_GLOBAL_DIRECT");
});

test("GuardEngine blocks when protected domain rule routes to DIRECT and generates YAML", () => {
  const guard = new GuardEngine(getDefaultConfig());
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "rule" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  guard.updateExitIpState({
    current: {
      ip: "198.51.100.1",
      countryCode: "JP",
      country: "Japan",
      checkedAt: new Date().toISOString(),
      source: "test",
    },
    previous: null,
    countryJumped: false,
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
  });
  const d = guard.evaluate("js.stripe.com");
  assert.equal(d.action, "BLOCK");
  assert.equal(d.reasonCode, "RULE_ROUTES_DIRECT");
  assert.ok(d.yamlSnippet?.includes("DOMAIN-SUFFIX,stripe.com,Proxy"));
});

test("GuardEngine blocks when exit IP is in banned country (CN or HK)", () => {
  const guard = new GuardEngine(getDefaultConfig());
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "rule" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  for (const cc of ["CN", "HK"]) {
    guard.updateExitIpState({
      current: {
        ip: "192.0.2.10",
        countryCode: cc,
        country: cc === "CN" ? "China" : "Hong Kong",
        checkedAt: new Date().toISOString(),
        source: "test",
      },
      previous: null,
      countryJumped: false,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    });
    const d = guard.evaluate("claude.ai");
    assert.equal(d.action, "BLOCK");
    assert.equal(d.reasonCode, "BANNED_EXIT_COUNTRY");
  }
});

test("GuardEngine allows claude.ai safely when mode=rule, rule=Proxy, exit=US", () => {
  const guard = new GuardEngine(getDefaultConfig());
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "rule" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  guard.updateExitIpState({
    current: {
      ip: "8.8.8.8",
      countryCode: "US",
      country: "United States",
      checkedAt: new Date().toISOString(),
      source: "test",
    },
    previous: null,
    countryJumped: false,
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
  });
  const d = guard.evaluate("claude.ai");
  assert.equal(d.action, "ALLOW");
  assert.equal(d.reasonCode, "SAFE");
});

test("GuardEngine warns (or blocks in strictMode) on cross-country IP jump", () => {
  const cfg = getDefaultConfig();
  const guard = new GuardEngine(cfg);
  guard.updateClashSnapshot({
    connected: true,
    version: "v1.19.32",
    configs: { mode: "rule" },
    proxies: baseProxies,
    rules: baseRules,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
  });
  guard.updateExitIpState({
    current: {
      ip: "8.8.8.8",
      countryCode: "US",
      country: "United States",
      checkedAt: new Date().toISOString(),
      source: "test",
    },
    previous: {
      ip: "1.1.1.1",
      countryCode: "JP",
      country: "Japan",
      checkedAt: new Date().toISOString(),
      source: "test",
    },
    countryJumped: true,
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
  });

  assert.equal(guard.evaluate("claude.ai").action, "WARN");
  guard.updateConfig({ ...cfg, strictMode: true });
  assert.equal(guard.evaluate("claude.ai").action, "BLOCK");
  assert.equal(guard.evaluate("claude.ai").reasonCode, "EXIT_IP_JUMPED");
});

test("ExitIpProber ignores CN->JP recovery as jump and clears jump once stable", async () => {
  let step = 0;
  const sequence = [
    { ip: "192.0.2.10", countryCode: "CN", country: "China" },
    { ip: "198.51.100.42", countryCode: "JP", country: "Japan" },
    { ip: "8.8.8.8", countryCode: "US", country: "United States" },
    { ip: "8.8.8.9", countryCode: "US", country: "United States" },
  ];
  const prober = new ExitIpProber(getDefaultConfig(), async () => {
    const item = sequence[step++];
    return { ...item, checkedAt: new Date().toISOString(), source: "test" };
  });

  await prober.probeNow();
  const afterRecover = await prober.probeNow(); // CN -> JP recovery
  assert.equal(afterRecover.countryJumped, false);

  const afterJump = await prober.probeNow(); // JP -> US cross-country jump
  assert.equal(afterJump.countryJumped, true);

  const afterStable = await prober.probeNow(); // US -> US stable
  assert.equal(afterStable.countryJumped, false);
});

test("Watchdog logs CLASH_OFFLINE event when Mihomo controller is unreachable", async () => {
  process.env.CLAUDEBAN_NO_NOTIFY = "1";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claudeban-offline-"));
  const store = new Store(path.join(tmpDir, "test.db"));
  const cfg = getDefaultConfig();
  cfg.mihomoTcpUrl = "http://127.0.0.1:19999";

  const mihomo = new MihomoClient(cfg, { kind: "tcp", baseUrl: cfg.mihomoTcpUrl });
  const exitIpProber = new ExitIpProber(cfg, async () => ({
    ip: "198.51.100.42",
    countryCode: "JP",
    country: "Japan",
    checkedAt: new Date().toISOString(),
    source: "test",
  }));
  const guard = new GuardEngine(cfg);
  const notifier = new MacNotifier(false);
  const watchdog = new Watchdog(cfg, mihomo, exitIpProber, guard, store, notifier);

  try {
    await watchdog.syncOnce();
    const events = store.getRecentEvents(10);
    assert.ok(events.some((e) => e.action === "BLOCK" && e.reasonCode === "CLASH_OFFLINE"));
  } finally {
    watchdog.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { NodeApproval } from "../src/node-approval.js";
import { GateProxyServer } from "../src/proxy-server.js";
import net from "node:net";

test("node approval survives restart, rejects stale confirmation and preserves normal rules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-node-"));
  try {
    const file = path.join(dir, "state");
    const approval = new NodeApproval(file);
    const guard = new GuardEngine(getDefaultConfig(), approval);
    const setNode = (now: string) => guard.updateClashSnapshot({
      connected: true, version: "test", configs: {mode:"rule"}, rules: baseRules,
      proxies: {...baseProxies, Proxy: {...baseProxies.Proxy, now}},
      lastSyncAt: null, lastError: null
    });
    setNode("JP-01");
    setNode("JP-01");
    assert.equal(Boolean(approval.change), false);
    setNode("US-01");
    const id = approval.change!.id;
    assert.equal(guard.evaluate("claude.ai").reasonCode, "NODE_CHANGE_PENDING");
    assert.equal(guard.evaluate("example.com").action, "ALLOW");
    assert.equal(new NodeApproval(file).change?.id, id);
    setNode("JP-01");
    assert.equal(approval.confirm(id), false);
    guard.updateExitIpState({...regionProbe("JP"), lastError: "timeout"});
    assert.ok(approval.change);
    guard.updateExitIpState(regionProbe("JP"));
    assert.equal(approval.change, null);
    assert.equal(new NodeApproval(file).change, null);
    assert.notEqual(guard.evaluate("claude.ai").reasonCode, "NODE_CHANGE_PENDING");
  } finally { fs.rmSync(dir, {recursive:true}); }
});

test("pending node returns HTTP 503 on a real localhost CONNECT and closes only protected TUN flows", async () => {
  const cfg = getDefaultConfig();
  const approval = new NodeApproval();
  const guard = new GuardEngine(cfg, approval);
  const store = new Store(":memory:");
  const notify = new MacNotifier(false);
  const server = new GateProxyServer(cfg,guard,store,notify);
  const closed: string[] = [];
  const mihomo = new MihomoClient(cfg);
  mihomo.closeConnection = async id => { closed.push(id); };
  const watchdog = new Watchdog(cfg,mihomo,new ExitIpProber(cfg),guard,store,notify);
  try {
    approval.observe("A"); approval.observe("B");
    const port = await server.start(0);
    const reply = await new Promise<string>((resolve,reject) => {
      const client = net.connect(port,"127.0.0.1",() => client.write("CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai\r\n\r\n"));
      client.setTimeout(2000,()=>client.destroy(new Error("timeout")));
      client.once("error",reject);
      client.once("data",data=>{resolve(data.toString()); client.destroy();});
    });
    assert.match(reply,/^HTTP\/1.1 503/);
    await watchdog["processConnections"](["claude.ai","example.com"].map(host => ({
      id: host,start:"",rule:"",rulePayload:"",metadata:{host},chains:["US-01"],upload:0,download:0
    })), "rule");
    assert.deepEqual(closed,["claude.ai"]);
  } finally { await server.stop(); store.close(); }
});

function regionProbe(countryCode: string) {
  const now = new Date().toISOString();
  return {current:{ip:"192.0.2.8",countryCode,country:countryCode,checkedAt:now,source:"fixture"},
    previous:null,countryJumped:false,lastCheckedAt:now,lastError:null};
}

test("region stays locked through node confirmation, probe failure, stale readings and reconnect", () => {
  const config = {...getDefaultConfig(), preferredRegion:"JP"};
  const approval = new NodeApproval();
  const guard = new GuardEngine(config, approval);
  const snapshot = (now:string) => guard.updateClashSnapshot({
    connected:true,version:"test",configs:{mode:"rule"},rules:baseRules,
    proxies:{...baseProxies,Proxy:{...baseProxies.Proxy,now}},lastSyncAt:null,lastError:null
  });
  snapshot("JP-01");
  assert.equal(guard.evaluate("claude.ai").reasonCode,"REGION_UNVERIFIED");
  guard.updateExitIpState(regionProbe("JP"));
  assert.notEqual(guard.evaluate("claude.ai").action,"BLOCK");
  snapshot("US-01");
  assert.equal(guard.regionPolicy.actual,"");
  guard.updateExitIpState(regionProbe("US"));
  assert.equal(guard.evaluate("claude.ai").reasonCode,"REGION_MISMATCH");
  assert.equal(guard.evaluate("api.anthropic.com").action,"BLOCK");
  assert.equal(guard.evaluate("example.org").action,"ALLOW");
  assert.ok(approval.change);
  assert.equal(guard.evaluate("claude.ai").action,"BLOCK");
  guard.updateExitIpState({...regionProbe("JP"),lastError:"timeout"});
  assert.equal(guard.evaluate("claude.ai").reasonCode,"REGION_UNVERIFIED");
  guard.updateExitIpState({...regionProbe("JP"),lastCheckedAt:new Date(0).toISOString()});
  assert.equal(guard.regionPolicy.blocked,true);
  snapshot("JP-01");
  guard.updateExitIpState(regionProbe("JP"));
  assert.equal(approval.change, null);
  assert.notEqual(guard.evaluate("claude.ai").action,"BLOCK");
  guard.updateConfig({...config, preferredRegion:"US"});
  assert.equal(guard.regionPolicy.blocked,true);
  guard.updateConfig({...config, preferredRegion:""});
  assert.equal(guard.regionPolicy.blocked,false);
});

test("region mismatch rejects real localhost CONNECT, closes only protected TUN fixtures and rejects obsolete probes", async () => {
  const cfg = {...getDefaultConfig(),preferredRegion:"JP"};
  const guard = new GuardEngine(cfg);
  const store = new Store(":memory:");
  const notify = new MacNotifier(false);
  const server = new GateProxyServer(cfg,guard,store,notify);
  const closed:string[] = [];
  const mihomo = new MihomoClient(cfg);
  mihomo.closeConnection = async id => { closed.push(id); };
  let probes = 0;
  const prober = new ExitIpProber(cfg,async () => regionProbe(++probes === 1 ? "JP" : "US").current);
  const watcher = new Watchdog(cfg,mihomo,prober,guard,store,notify);
  try {
    const pending = watcher.probeIpNow();
    guard.updateClashSnapshot({connected:true,version:"test",configs:{mode:"rule"},rules:baseRules,
      proxies:baseProxies,lastSyncAt:null,lastError:null});
    await pending;
    assert.equal(probes,2);
    assert.equal(prober.getState().previous, null);
    assert.equal(guard.getExitIpState().countryJumped, false);
    assert.equal(guard.regionPolicy.actual,"US");
    const port=await server.start(0);
    const reply=await new Promise<string>((resolve,reject)=>{
      const socket=net.connect(port,"127.0.0.1",()=>socket.write("CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai\r\n\r\n"));
      socket.setTimeout(2500,()=>socket.destroy(new Error("timeout")));
      socket.once("error",reject);
      socket.once("data",data=>{resolve(data.toString());socket.destroy();});
    });
    assert.match(reply,/^HTTP\/1.1 503/);
    await watcher["processConnections"](["claude.ai","example.com"].map(host => ({
      id:host,start:"",rule:"",rulePayload:"",metadata:{host},chains:["US-01"],upload:0,download:0
    })), "rule");
    assert.deepEqual(closed,["claude.ai"]);
  } finally {await server.stop();store.close();}
});

test("selectExitProbeTargets follows Clash per-domain routing and preserves fail-closed safety", () => {
  const proxies: Record<string, MihomoProxy> = {
    DIRECT: { name: "DIRECT", type: "Direct" },
    Proxy: { name: "Proxy", type: "Selector", now: "JP-01", all: ["JP-01", "SG-01"] },
    Claude: { name: "Claude", type: "Selector", now: "JP-01", all: ["JP-01", "HK-01"] },
    Others: { name: "Others", type: "Selector", now: "DIRECT", all: ["DIRECT", "Proxy"] },
    "JP-01": { name: "JP-01", type: "Trojan" },
    "SG-01": { name: "SG-01", type: "Trojan" },
    "HK-01": { name: "HK-01", type: "Trojan" },
    "US-01": { name: "US-01", type: "Trojan" },
  };

  // 1. claude.ai -> Proxy (JP-01), Others -> DIRECT, cloudflare.com -> Proxy (JP-01) => uses only TLS probes
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "rule" },
      proxies,
      rules: [
        { type: "DomainSuffix", payload: "claude.ai", proxy: "Proxy" },
        { type: "DomainSuffix", payload: "cloudflare.com", proxy: "Proxy" },
        { type: "Match", payload: "", proxy: "Others" },
      ],
    }),
    ["cloudflare.com", "www.cloudflare.com"]
  );

  // 2. claude.ai -> Claude (JP-01), Others -> DIRECT, cloudflare.com -> Proxy (SG-01) => no eligible probe
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "rule" },
      proxies: {
        ...proxies,
        Proxy: { name: "Proxy", type: "Selector", now: "SG-01", all: ["JP-01", "SG-01"] },
      },
      rules: [
        { type: "DomainSuffix", payload: "claude.ai", proxy: "Claude" },
        { type: "DomainSuffix", payload: "cloudflare.com", proxy: "Proxy" },
        { type: "Match", payload: "", proxy: "Others" },
      ],
    }),
    []
  );

  // 3. All three share JP-01 => both TLS probes
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "rule" },
      proxies: {
        ...proxies,
        Others: { name: "Others", type: "Selector", now: "Proxy", all: ["Proxy", "DIRECT"] },
      },
      rules: [
        { type: "DomainSuffix", payload: "claude.ai", proxy: "Proxy" },
        { type: "DomainSuffix", payload: "cloudflare.com", proxy: "Proxy" },
        { type: "Match", payload: "", proxy: "Others" },
      ],
    }),
    ["cloudflare.com", "www.cloudflare.com"]
  );

  // 4. Direct mode or claude.ai -> DIRECT => never probes claude.ai directly
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "direct" },
      proxies,
      rules: [{ type: "DomainSuffix", payload: "claude.ai", proxy: "Proxy" }],
    }),
    []
  );
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "rule" },
      proxies,
      rules: [
        { type: "DomainSuffix", payload: "claude.ai", proxy: "DIRECT" },
        { type: "Match", payload: "", proxy: "Proxy" },
      ],
    }),
    []
  );

  // 5. claude.ai -> Claude (HK-01) while Others -> DIRECT and cloudflare.com -> US-01 => [] (safe fail-closed)
  assert.deepEqual(
    selectExitProbeTargets({
      connected: true,
      configs: { mode: "rule" },
      proxies: {
        ...proxies,
        Claude: { name: "Claude", type: "Selector", now: "HK-01", all: ["JP-01", "HK-01"] },
        Proxy: { name: "Proxy", type: "Selector", now: "US-01", all: ["US-01"] },
      },
      rules: [
        { type: "DomainSuffix", payload: "claude.ai", proxy: "Claude" },
        { type: "DomainSuffix", payload: "cloudflare.com", proxy: "Proxy" },
        { type: "Match", payload: "", proxy: "Others" },
      ],
    }),
    []
  );
});

test("Watchdog re-probes immediately when Clash reconnects on the same leaf node", async () => {
  process.env.CLAUDEBAN_NO_NOTIFY = "1";
  const cfg = { ...getDefaultConfig(), preferredRegion: "JP" };
  const store = new Store(":memory:");
  const guard = new GuardEngine(cfg);
  const notify = new MacNotifier(false);
  const mihomo = new MihomoClient(cfg);

  let shouldFail = false;
  mihomo.getVersion = async () => {
    if (shouldFail) throw new Error("socket unavailable");
    return { version: "v1.19.32" };
  };
  mihomo.getConfigs = async () => ({ mode: "rule" });
  mihomo.getProxies = async () => baseProxies;
  mihomo.getRules = async () => baseRules;
  mihomo.getConnections = async () => ({ downloadTotal: 0, uploadTotal: 0, connections: [] });

  let probeCount = 0;
  let notifySecondProbe: (() => void) | null = null;
  const secondProbeDone = new Promise<void>((resolve) => {
    notifySecondProbe = resolve;
  });

  const prober = new ExitIpProber(cfg, async () => {
    probeCount++;
    const info = regionProbe("JP").current;
    if (probeCount >= 2 && notifySecondProbe) {
      queueMicrotask(notifySecondProbe);
    }
    return info;
  });
  const watcher = new Watchdog(cfg, mihomo, prober, guard, store, notify);

  try {
    await watcher.syncOnce();
    await watcher.probeIpNow();
    assert.equal(probeCount, 1);
    assert.equal(guard.regionPolicy.blocked, false);

    // Simulate transient Clash controller failure
    shouldFail = true;
    await watcher.syncOnce();
    assert.equal(guard.getClashSnapshot().connected, false);
    assert.equal(guard.regionPolicy.blocked, true);

    // Clash reconnects with the exact same leaf node (JP-01)
    shouldFail = false;
    await watcher.syncOnce();
    await Promise.race([
      secondProbeDone,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Expected reconnect re-probe")), 2000)),
    ]);
    // Give applyProbe microtask a tick to update GuardEngine after prober resolves
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(probeCount, 2);
    assert.equal(guard.regionPolicy.actual, "JP");
    assert.equal(guard.regionPolicy.blocked, false);
  } finally {
    watcher.stop();
    store.close();
  }
});

test("automatic region checks coalesce, verify return jumps and back off after errors", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const cfg = {...getDefaultConfig(), preferredRegion: "JP", strictMode: true};
  const store = new Store(":memory:");
  const guard = new GuardEngine(cfg);
  const mihomo = new MihomoClient(cfg);
  mihomo.getVersion = async () => ({version: "test"});
  mihomo.getConfigs = async () => ({mode: "rule", tun: {enable: true}});
  mihomo.getProxies = async () => baseProxies;
  mihomo.getRules = async () => baseRules;
  mihomo.getConnections = async () => ({downloadTotal: 0, uploadTotal: 0, connections: []});
  let count = 0;
  const countries = ["JP", "US", "JP", "JP", "", "", "JP"];
  const prober = new ExitIpProber(cfg, async () => {
    const code = countries[count++];
    if (!code) throw new Error("timeout");
    return regionProbe(code).current;
  });
  const watcher = new Watchdog(cfg, mihomo, prober, guard, store, new MacNotifier(false));
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await watcher.start();
    await advance(29999);
    assert.equal(count, 1);
    await advance(1);
    assert.equal(guard.regionPolicy.blocked, true);
    await Promise.all([watcher.probeIpNow(), watcher.probeIpNow()]);
    assert.equal(count, 3);
    assert.equal(guard.evaluate("claude.ai").reasonCode, "EXIT_IP_JUMPED");
    await advance(5000);
    assert.equal(guard.evaluate("claude.ai").action, "ALLOW");
    await advance(30000);
    assert.equal(guard.regionPolicy.actual, "");
    await advance(10000);
    await advance(19999);
    assert.equal(count, 6);
    await advance(1);
    assert.equal(guard.regionPolicy.actual, "JP");
    watcher.stop();
    await advance(60000);
    assert.equal(count, 7);
  } finally {
    watcher.stop();
    store.close();
  }
});

test("default protection rejects expired, failed and invalidated readings and split routes", () => {
  const guard = new GuardEngine(getDefaultConfig());
  const snapshot = { connected: true, version: "test", configs: {mode: "rule"}, proxies: baseProxies,
    rules: baseRules, lastSyncAt: null, lastError: null };
  guard.updateClashSnapshot(snapshot);
  assert.equal(guard.evaluate("claude.ai").reasonCode, "EXIT_IP_UNKNOWN");
  guard.updateExitIpState(regionProbe("JP"));
  assert.equal(guard.evaluate("claude.ai").action, "ALLOW");
  guard.updateExitIpState({...regionProbe("JP"), lastError: "timeout"});
  assert.equal(guard.evaluate("claude.ai").action, "BLOCK");
  guard.updateExitIpState({...regionProbe("JP"), lastCheckedAt: new Date(0).toISOString()});
  assert.equal(guard.evaluate("claude.ai").action, "BLOCK");
  guard.updateExitIpState(regionProbe("JP"));
  guard.invalidateNetwork();
  assert.equal(guard.evaluate("claude.ai").action, "BLOCK");
  guard.updateExitIpState(regionProbe("JP"));
  guard.updateClashSnapshot({...snapshot, configs: {mode:"rule",tun:{enable:true}}});
  assert.equal(guard.evaluate("claude.ai").action, "BLOCK");
  guard.updateClashSnapshot({...snapshot, rules: [baseRules[0], {...baseRules[1], proxy:"Other"}],
    proxies: {...baseProxies, Other:{name:"Other", type:"Trojan"}}});
  guard.updateExitIpState(regionProbe("JP"));
  assert.equal(guard.evaluate("api.anthropic.com").reasonCode, "ROUTE_UNVERIFIED");
  assert.equal(guard.evaluate("example.org").action, "ALLOW");
});

test("manual lock survives restart, and unlocking invalidates previously good probes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-lock-"));
  try {
    const make = () => new GuardEngine(getDefaultConfig(), undefined, path.join(dir, "lock"));
    make().setManualLock(true);
    const restarted = make();
    restarted.updateClashSnapshot({connected:true,version:"test",configs:{mode:"rule"},
      proxies:baseProxies,rules:baseRules,lastSyncAt:null,lastError:null});
    restarted.updateExitIpState(regionProbe("JP"));
    assert.equal(restarted.evaluate("claude.ai").reasonCode, "MANUAL_LOCK");
    assert.equal(restarted.evaluate("example.org").action,"ALLOW");
    restarted.setManualLock(false);
    assert.equal(make().manualLock,false);
    assert.equal(restarted.evaluate("claude.ai").reasonCode,"EXIT_IP_UNKNOWN");
  } finally { fs.rmSync(dir,{recursive:true}); }
});
