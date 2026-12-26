import test from "node:test";
import assert from "node:assert/strict";
import { statusHealth } from "../src/dashboard-server.js";

test("routing recovers while gate coverage remains independently visible", () => {
  for (const systemRouted of [false, true]) {
    for (const observed of [false, true]) {
      const coverage = {systemRouted, observed};
      for (const warning of [false, true]) {
        assert.deepEqual(statusHealth(true, warning, coverage), {networkHealth:"danger", health:"danger"});
      }
      assert.deepEqual(statusHealth(false, true, coverage), {networkHealth:"warn", health:"warn"});
      assert.deepEqual(statusHealth(false, false, coverage), {
        networkHealth:"safe", health:systemRouted && observed ? "safe" : "warn"
      });
    }
  }
});

import { getDefaultConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import { GuardEngine } from "../src/guard.js";
import { ExitIpProber } from "../src/exit-ip.js";
import { MihomoClient } from "../src/mihomo.js";
import { MacNotifier } from "../src/notifier.js";
import { Watchdog } from "../src/watchdog.js";

test("transient controller loss pauses access, rediscovers the endpoint and verifies again without an offline alarm", async () => {
  const cfg = {...getDefaultConfig(), preferredRegion:"JP"};
  const store = new Store(":memory:");
  const guard = new GuardEngine(cfg);
  const client = new MihomoClient(cfg, {kind:"tcp", baseUrl:"http://127.0.0.1:1"});
  let attempts = 0, refreshes = 0, probes = 0;
  client.refreshEndpoint = () => { refreshes++; return client.getEndpoint(); };
  client.getVersion = async () => {
    if (++attempts % 2 === 1) throw new Error("controller starting");
    return {version:"fixture"};
  };
  client.getConfigs = async () => ({mode:"rule",tun:{enable:true}});
  client.getProxies = async () => ({});
  client.getRules = async () => [];
  client.getConnections = async () => ({connections:[],uploadTotal:0,downloadTotal:0});
  const prober = new ExitIpProber(cfg, async () => {
    probes++;
    return {ip:"192.0.2.1",countryCode:"JP",country:"Japan",checkedAt:new Date().toISOString(),source:"test"};
  });
  const watcher = new Watchdog(cfg,client,prober,guard,store,new MacNotifier(false));
  try {
    for (const round of [1,2]) {
      const sync = watcher.syncOnce();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(watcher.verifyingNetwork,true);
      assert.equal(guard.regionPolicy.blocked,true);
      assert.equal(guard.evaluate("claude.ai").action,"BLOCK");
      await sync;
      if (round === 1) await watcher.probeIpNow();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(refreshes,round);
      assert.equal(probes,round);
      assert.equal(watcher.verifyingNetwork,false);
      assert.equal(guard.regionPolicy.actual,"JP");
      assert.equal(store.getRecentEvents().length,0);
    }
  } finally { watcher.stop(); store.close(); }
});
