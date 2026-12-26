import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyStartupItem,
  computeProcessTreeRss,
  formatSchedule,
  listStartupItems,
  parseLaunchctlDisabled,
  parseLaunchctlList,
  toggleStartupItems,
  type ExecFn,
} from "../src/startup-manager.js";

test("parseLaunchctlList parses PID, exit code, and labels with spaces/unicode", () => {
  const sample = [
    "PID\tStatus\tLabel",
    "761\t0\tcom.tiny.content-factory-workbench",
    "-\t255\tcom.tiny.content-factory-workbench-vps-tunnel",
    "-\t0\t淘宝桌面版",
    "1343\t255\tcom.tiny.content-factory-workbench-vps-gui-tunnel",
  ].join("\n");
  const map = parseLaunchctlList(sample);
  assert.deepEqual(map.get("com.tiny.content-factory-workbench"), { pid: 761, lastExitCode: 0 });
  assert.deepEqual(map.get("com.tiny.content-factory-workbench-vps-tunnel"), {
    pid: null,
    lastExitCode: 255,
  });
  assert.deepEqual(map.get("淘宝桌面版"), { pid: null, lastExitCode: 0 });
  assert.deepEqual(map.get("com.tiny.content-factory-workbench-vps-gui-tunnel"), {
    pid: 1343,
    lastExitCode: 255,
  });
});

test("parseLaunchctlDisabled extracts enabled and disabled labels", () => {
  const sample = `
    "com.epicgames.launcher" => disabled
    "淘宝桌面版" => disabled
    "com.logi.ghub" => enabled
  `;
  const map = parseLaunchctlDisabled(sample);
  assert.equal(map.get("com.epicgames.launcher"), true);
  assert.equal(map.get("淘宝桌面版"), true);
  assert.equal(map.get("com.logi.ghub"), false);
});

test("computeProcessTreeRss sums recursive child process RSS", () => {
  const ps = [
    "PID PPID RSS",
    "776 1 2000",
    "1107 776 400000",
    "1200 1107 50000",
    "745 1 800000",
  ].join("\n");
  const tree = computeProcessTreeRss(ps);
  assert.equal(tree.get(776), 452000 * 1024);
  assert.equal(tree.get(1107), 450000 * 1024);
  assert.equal(tree.get(745), 800000 * 1024);
});

test("classifyStartupItem groups items and marks protected items", () => {
  assert.equal(
    classifyStartupItem("com.tiny.wechat-topic-radar", "/usr/bin/python3", "user-agent").group,
    "content-factory"
  );
  assert.equal(
    classifyStartupItem("homebrew.mxcl.ollama", "/opt/homebrew/bin/ollama", "user-agent").group,
    "ai-local"
  );
  assert.equal(
    classifyStartupItem("com.google.GoogleUpdater.wake", "/tmp/GoogleUpdater", "user-agent").group,
    "updater"
  );
  assert.equal(
    classifyStartupItem("com.logi.ghub.updater", "/Applications/lghub.app", "system-daemon").group,
    "updater"
  );
  assert.equal(
    classifyStartupItem("com.netease.uuremote.daemon", "/Applications/UURemote.app", "system-daemon")
      .group,
    "system"
  );
  assert.equal(
    classifyStartupItem("io.github.clash-verge-rev.clash-verge-rev", "/Applications/Clash Verge.app", "user-agent")
      .isProtected,
    true
  );
  assert.equal(
    classifyStartupItem("com.claudeban.claudegate", "/Applications/DevDock.app", "user-agent")
      .isProtected,
    true
  );
});

test("formatSchedule formats daemon, interval, calendar, and once modes", () => {
  assert.deepEqual(formatSchedule({ KeepAlive: true }), {
    runMode: "daemon",
    scheduleText: "常驻运行",
  });
  assert.deepEqual(formatSchedule({ StartInterval: 300 }), {
    runMode: "interval",
    scheduleText: "每 5 分钟",
  });
  assert.deepEqual(formatSchedule({ StartInterval: 3600 }), {
    runMode: "interval",
    scheduleText: "每 1 小时",
  });
  assert.deepEqual(formatSchedule({ StartCalendarInterval: { Hour: 4, Minute: 17 } }), {
    runMode: "calendar",
    scheduleText: "每天 04:17",
  });
  assert.deepEqual(formatSchedule({ RunAtLoad: true }), {
    runMode: "once",
    scheduleText: "开机运行一次",
  });
});

test("listStartupItems and toggleStartupItems handle enabled, disabled, backups, errors, and admin guards", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devdock-startup-"));
  try {
    const userDir = path.join(tmp, "LaunchAgents");
    const disDir = path.join(tmp, "LaunchAgents.disabled");
    const sysAgents = path.join(tmp, "SysAgents");
    const sysDaemons = path.join(tmp, "SysDaemons");
    const disLoginFile = path.join(tmp, "disabled-login-items.json");

    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(disDir, { recursive: true });
    fs.mkdirSync(sysAgents, { recursive: true });
    fs.mkdirSync(sysDaemons, { recursive: true });

    const plistData: Record<string, Record<string, unknown>> = {
      [path.join(userDir, "com.tiny.worker.plist")]: {
        Label: "com.tiny.content-factory-shortcut-worker",
        ProgramArguments: ["/bin/zsh", "/tmp/supervise_worker.sh"],
        KeepAlive: true,
        RunAtLoad: true,
      },
      [path.join(userDir, "com.tiny.vps.plist")]: {
        Label: "com.tiny.content-factory-workbench-vps-tunnel",
        ProgramArguments: ["/usr/bin/ssh", "-N"],
        KeepAlive: true,
        RunAtLoad: true,
      },
      [path.join(userDir, "com.tiny.vps-gui.plist")]: {
        Label: "com.tiny.content-factory-workbench-vps-gui-tunnel",
        ProgramArguments: ["/usr/bin/ssh", "-N"],
        KeepAlive: true,
        RunAtLoad: true,
      },
      [path.join(disDir, "com.omlx.server.plist")]: {
        Label: "com.omlx.server",
        ProgramArguments: ["/tmp/omlx", "serve"],
        KeepAlive: true,
        RunAtLoad: true,
      },
      [path.join(sysDaemons, "com.netease.uuremote.daemon.plist")]: {
        Label: "com.netease.uuremote.daemon",
        ProgramArguments: ["/Applications/UURemote.app/Contents/MacOS/UURemoteDaemon"],
        KeepAlive: true,
      },
    };

    for (const p of Object.keys(plistData)) {
      fs.writeFileSync(p, "<plist/>", "utf8");
    }
    // Backup file that must be ignored
    fs.writeFileSync(path.join(userDir, "com.tiny.worker.plist.bak"), "<plist/>", "utf8");

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockExec: ExecFn = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "plutil") {
        const target = args[args.length - 1];
        if (!plistData[target]) throw new Error("missing plist");
        return { stdout: JSON.stringify(plistData[target]), stderr: "" };
      }
      if (cmd === "launchctl" && args[0] === "list") {
        return {
          stdout: [
            "PID\tStatus\tLabel",
            "776\t0\tcom.tiny.content-factory-shortcut-worker",
            "-\t255\tcom.tiny.content-factory-workbench-vps-tunnel",
            "1343\t255\tcom.tiny.content-factory-workbench-vps-gui-tunnel",
            "600\t0\tcom.netease.uuremote.daemon",
          ].join("\n"),
          stderr: "",
        };
      }
      if (cmd === "launchctl" && args[0] === "print-disabled") {
        return { stdout: '"com.omlx.server" => disabled\n', stderr: "" };
      }
      if (cmd === "ps") {
        return {
          stdout: ["PID PPID RSS", "776 1 2000", "1107 776 100000"].join("\n"),
          stderr: "",
        };
      }
      if (cmd === "osascript") {
        return { stdout: "Maccy\t/Applications/Maccy.app\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const deps = {
      platform: "darwin" as const,
      uid: 501,
      userAgentsDir: userDir,
      disabledAgentsDir: disDir,
      systemAgentsDir: sysAgents,
      systemDaemonsDir: sysDaemons,
      disabledLoginItemsFile: disLoginFile,
      exec: mockExec,
    };

    const overview = await listStartupItems(deps);
    assert.equal(overview.summary.total, 6);
    assert.equal(overview.summary.enabledCount, 5);
    assert.equal(overview.summary.errorCount, 1);

    const vpsGui = overview.items.find((i) => i.label === "com.tiny.content-factory-workbench-vps-gui-tunnel");
    assert.ok(vpsGui);
    assert.equal(vpsGui.running, true);
    assert.equal(vpsGui.lastExitCode, 255);
    assert.ok(vpsGui.note.includes("上次退出码 255"));

    const worker = overview.items.find((i) => i.label === "com.tiny.content-factory-shortcut-worker");
    assert.ok(worker);
    assert.equal(worker.group, "content-factory");
    assert.equal(worker.rssBytes, 102000 * 1024);

    const vps = overview.items.find((i) => i.label === "com.tiny.content-factory-workbench-vps-tunnel");
    assert.ok(vps);
    assert.equal(vps.lastExitCode, 255);
    assert.ok(vps.note.includes("255"));

    const omlx = overview.items.find((i) => i.label === "com.omlx.server");
    assert.ok(omlx);
    assert.equal(omlx.enabled, false);

    // A name collision must not overwrite an older backup or stop the service.
    const backup = path.join(disDir, "com.tiny.vps.plist");
    fs.writeFileSync(backup, "keep");
    calls.length = 0;
    const conflict = await toggleStartupItems({ ids: [vps.id], enable: false }, deps);
    assert.equal(conflict.ok, false);
    assert.equal(fs.readFileSync(backup, "utf8"), "keep");
    assert.ok(!calls.some(c => ["bootout", "disable"].includes(c.args[0])));
    fs.unlinkSync(backup);
    const failing = (action: string) => ({
      ...deps,
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "launchctl" && args[0] === action) throw new Error("simulated " + action);
        return mockExec(cmd, args);
      },
    });
    const refused = await toggleStartupItems({ ids: [vps.id], enable: false }, failing("disable"));
    assert.equal(refused.ok, false);
    assert.ok(fs.existsSync(vps.plistPath!));

    // Disable VPS tunnel
    calls.length = 0;
    const offRes = await toggleStartupItems({ ids: [vps.id], enable: false }, deps);
    assert.equal(offRes.ok, true);
    assert.equal(fs.existsSync(path.join(userDir, "com.tiny.vps.plist")), false);
    assert.equal(fs.existsSync(path.join(disDir, "com.tiny.vps.plist")), true);
    assert.ok(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "bootout"));
    assert.ok(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "disable"));

    // Move plist metadata map to disabled path for subsequent re-enable lookup
    plistData[path.join(disDir, "com.tiny.vps.plist")] = plistData[path.join(userDir, "com.tiny.vps.plist")];

    const failedStart = await toggleStartupItems({ ids: [vps.id], enable: true }, failing("bootstrap"));
    assert.equal(failedStart.ok, false);
    assert.equal(fs.readFileSync(backup, "utf8"), "<plist/>");
    assert.equal(fs.existsSync(vps.plistPath!), false);

    // Re-enable VPS tunnel
    calls.length = 0;
    const onRes = await toggleStartupItems({ ids: [vps.id], enable: true }, deps);
    assert.equal(onRes.ok, true);
    assert.equal(fs.existsSync(path.join(userDir, "com.tiny.vps.plist")), true);
    assert.equal(fs.existsSync(path.join(disDir, "com.tiny.vps.plist")), false);
    assert.ok(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "enable"));
    assert.ok(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "bootstrap"));

    // Reject system daemon & unknown ID
    const guardRes = await toggleStartupItems(
      { ids: ["system-daemon:com.netease.uuremote.daemon", "user-agent:unknown"], enable: false },
      deps
    );
    assert.equal(guardRes.ok, false);
    assert.equal(guardRes.results[0].ok, false);
    assert.ok(guardRes.results[0].message.includes("管理员"));
    assert.equal(guardRes.results[1].ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
