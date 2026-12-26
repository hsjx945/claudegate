import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CleanerBadRequestError,
  CleanerConflictError,
  CleanerCoordinator,
} from "../src/cleaner/coordinator.js";
import {
  executePlanTarget,
  purgeVerifiedDirectoryByManifest,
  verifyAuthorizedTarget,
} from "../src/cleaner/executor.js";
import {
  auditDependencyTarget,
  scanDependencies,
} from "../src/cleaner/dep-scanner.js";
import { scanJunk } from "../src/cleaner/junk-scanner.js";
import {
  parseOllamaList,
  parseOllamaPs,
  reprobeModelTarget,
  scanModels,
} from "../src/cleaner/model-scanner.js";
import { DashboardServer } from "../src/dashboard-server.js";
import { Store } from "../src/db.js";
import { ExitIpProber } from "../src/exit-ip.js";
import { GuardEngine } from "../src/guard.js";
import { MihomoClient } from "../src/mihomo.js";
import { MacNotifier } from "../src/notifier.js";
import { GateProxyServer } from "../src/proxy-server.js";
import { Watchdog } from "../src/watchdog.js";
import { getDefaultConfig } from "../src/config.js";
import { scanProjects } from "../src/cleaner/project-scanner.js";
import {
  captureAncestorChain,
  captureFileIdentity,
  checkBidirectionalProtection,
  ConcurrencyTracker,
  createDefaultCleanerDeps,
  createExecWithTracker,
  parseDfOutput,
} from "../src/cleaner/size-utils.js";
import {
  CleanerSnapshotStore,
  computePlanExpiry,
  PLAN_TTL_MS,
  SNAPSHOT_SCOPE_TTL_MS,
  toPublicScanSnapshot,
} from "../src/cleaner/snapshot-store.js";
import type { CleanerConfig } from "../src/config.js";

function makeTempDir(prefix = "devdock-cleaner-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig(overrides: Partial<CleanerConfig> = {}): CleanerConfig {
  return {
    configRevision: "rev-1",
    projectRoots: [],
    discoveredProjectRoots: [],
    modelRoots: [],
    excludePaths: [],
    ignoredItemPaths: [],
    staleThresholdDays: 90,
    ...overrides,
  };
}

function initTempGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, env });
  // Detached Git maintenance may recreate info/refs while the fixture is being removed.
  execFileSync("git", ["config", "maintenance.auto", "false"], { cwd: repoDir, env });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, env });
}

test("Git read-only scan does not modify .git/index inode or mtimeNs (Astra Round-2 P0-1)", async () => {
  const root = makeTempDir();
  try {
    const projectsRoot = path.join(root, "coding");
    const repoDir = path.join(projectsRoot, "repo-a");
    initTempGitRepo(repoDir);

    // Make tracked file stat-dirty (same content, future mtime) so normal `git status` rewrites index
    const readmePath = path.join(repoDir, "README.md");
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(readmePath, future, future);

    const indexPath = path.join(repoDir, ".git", "index");
    const before = fs.lstatSync(indexPath, { bigint: true });

    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
    });
    const cfg = makeBaseConfig({ projectRoots: [projectsRoot] });

    const depRes = await scanDependencies(cfg, deps);
    const projRes = await scanProjects(cfg, deps, depRes.items);
    assert.equal(projRes.items.length, 1);
    assert.equal(projRes.items[0].gitStatus.gitAuditState, "ok");

    const after = fs.lstatSync(indexPath, { bigint: true });
    assert.equal(after.ino, before.ino, ".git/index inode must not change");
    assert.equal(after.mtimeNs, before.mtimeNs, ".git/index mtimeNs must not change");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dep-scanner enforces immediate-parent markers, Astra P0-1 risks, Git-tracked protection, and two-stage nested repo audit", async () => {
  const root = makeTempDir();
  try {
    const projectsRoot = path.join(root, "coding");
    const proj = path.join(projectsRoot, "app");
    initTempGitRepo(proj);

    // Immediate package.json + artifacts
    fs.writeFileSync(path.join(proj, "package.json"), '{"name":"app"}');
    fs.mkdirSync(path.join(proj, "node_modules", "local-pkg", ".git"), { recursive: true });
    fs.writeFileSync(path.join(proj, "node_modules", "local-pkg", "index.js"), "x");
    fs.mkdirSync(path.join(proj, ".next"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".next", "build.js"), "x");
    fs.mkdirSync(path.join(proj, "dist"), { recursive: true });
    fs.writeFileSync(path.join(proj, "dist", "bundle.js"), "x");
    // Tracked build/ folder inside git -> must be protected!
    fs.mkdirSync(path.join(proj, "build"), { recursive: true });
    fs.writeFileSync(path.join(proj, "build", "script.sh"), "echo hi\n");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["add", "build/script.sh"], { cwd: proj, env });
    execFileSync("git", ["commit", "-m", "track build"], { cwd: proj, env });

    // Distant ancestor marker must NOT match deep unrelated dir (src/utils/dist)
    fs.mkdirSync(path.join(proj, "src", "utils", "dist"), { recursive: true });
    fs.writeFileSync(path.join(proj, "src", "utils", "dist", "helper.ts"), "export {};\n");

    // Python immediate marker + __pycache__
    const pyProj = path.join(projectsRoot, "pyapp");
    fs.mkdirSync(path.join(pyProj, "__pycache__"), { recursive: true });
    fs.writeFileSync(path.join(pyProj, "main.py"), "print(1)\n");
    fs.writeFileSync(path.join(pyProj, "__pycache__", "main.cpython-312.pyc"), "pyc");

    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
    });
    const res = await scanDependencies(makeBaseConfig({ projectRoots: [projectsRoot] }), deps);
    const byName = new Map(res.items.map((x) => [x.name, x]));

    // Distant src/utils/dist must NOT be matched
    assert.equal(byName.has(path.join("app", "src", "utils", "dist")), false);

    // node_modules: low, default trash, pruned with deepAuditState=not_checked & hasNestedGitRepo=null
    const nm = byName.get(path.join("app", "node_modules"))!;
    assert.ok(nm);
    assert.equal(nm.risk, "low");
    assert.equal(nm.defaultAction, "trash");
    assert.equal(nm.deepAuditState, "not_checked");
    assert.equal(nm.hasNestedGitRepo, null);

    // Stage-2 deep audit detects nested .git inside node_modules/local-pkg/.git
    const deep = await auditDependencyTarget(nm, []);
    assert.equal(deep.state, "blocked");
    assert.equal(deep.hasNestedGitRepo, true);

    // dist: danger, defaultAction=null
    const distItem = byName.get(path.join("app", "dist"))!;
    assert.ok(distItem);
    assert.equal(distItem.risk, "danger");
    assert.equal(distItem.defaultAction, null);

    // tracked build/: protected, allowedActions=[]
    const buildItem = byName.get(path.join("app", "build"))!;
    assert.ok(buildItem);
    assert.equal(buildItem.risk, "protected");
    assert.equal(buildItem.hasGitTrackedFiles, true);
    assert.deepEqual(buildItem.allowedActions, []);

    // __pycache__: safe (at scan time downgraded defaultAction to trash until deep audit)
    const pyCache = byName.get(path.join("pyapp", "__pycache__"))!;
    assert.ok(pyCache);
    assert.equal(pyCache.risk, "safe");
    assert.equal(pyCache.defaultAction, "trash");
    assert.ok(pyCache.allowedActions.includes("purge"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("project-scanner uses show-toplevel, detects stash, unpushed branch, sensitive ignored files, and git failure", async () => {
  const root = makeTempDir();
  try {
    const projectsRoot = path.join(root, "coding");
    const repo = path.join(projectsRoot, "complex-repo");
    initTempGitRepo(repo);

    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    // Add a stash
    fs.writeFileSync(path.join(repo, "README.md"), "# modified\n");
    execFileSync("git", ["stash", "push", "-m", "wip"], { cwd: repo, env });

    // Create another local branch with unpushed commit
    execFileSync("git", ["checkout", "-b", "feature/local"], { cwd: repo, env });
    fs.writeFileSync(path.join(repo, "feat.txt"), "hello\n");
    execFileSync("git", ["add", "feat.txt"], { cwd: repo, env });
    execFileSync("git", ["commit", "-m", "feat"], { cwd: repo, env });
    execFileSync("git", ["checkout", "main"], { cwd: repo, env });

    // Sensitive root file
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");

    // Non-repo subdirectory inside repo should not be reported as repo root
    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
    });
    const res = await scanProjects(
      makeBaseConfig({ projectRoots: [projectsRoot] }),
      deps,
      []
    );
    const item = res.items.find((p) => p.name === "complex-repo")!;
    assert.ok(item);
    assert.equal(item.gitStatus.gitAuditState, "ok");
    assert.equal(item.gitStatus.stashCount, 1);
    assert.ok(item.gitStatus.unpushedAllBranches >= 1);
    assert.ok(item.gitStatus.ignoredSensitiveFiles.includes(".env"));
    assert.equal(item.risk, "danger");

    // Simulate git failure -> gitAuditState=unknown, risk=danger (never safe)
    const failingDeps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      exec: async (cmd, args) => {
        if (cmd === "git") return { stdout: "", stderr: "fatal: boom", code: 128 };
        if (cmd === "du") return { stdout: "12\t" + repo + "\n", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    const failRes = await scanProjects(
      makeBaseConfig({ projectRoots: [projectsRoot] }),
      failingDeps,
      []
    );
    const failItem = failRes.items.find((p) => p.name === "complex-repo")!;
    assert.equal(failItem.gitStatus.gitAuditState, "unknown");
    assert.equal(failItem.risk, "danger");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FileIdentity detects replacement, ancestor symlink swap, and bidirectional protection", async () => {
  const root = makeTempDir();
  try {
    const allowed = path.join(root, "allowed");
    const sub = path.join(allowed, "proj");
    const important = path.join(sub, "important-data");
    fs.mkdirSync(important, { recursive: true });

    // Capture identity then recreate directory at exact same path
    const target = path.join(sub, "node_modules");
    fs.mkdirSync(target);
    const id1 = await captureFileIdentity(target);
    assert.ok(id1);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target);
    const id2 = await captureFileIdentity(target);
    assert.ok(id2);
    assert.notEqual(id1.ino, id2.ino, "recreated directory must have different inode");

    // Bidirectional protection: deleting parent `sub` when `sub/important-data` is excluded
    const check = checkBidirectionalProtection(sub, [important], []);
    assert.equal(check.blocked, true);
    assert.equal(check.reason, "contains_protected_path");

    // Ancestor symlink swap check
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const linkParent = path.join(allowed, "linked-parent");
    fs.symlinkSync(outside, linkParent, process.platform === "win32" ? "junction" : "dir");
    const anc = await captureAncestorChain(allowed, path.join(linkParent, "child"));
    assert.equal(anc.ok, false);
    assert.match(anc.reason ?? "", /ancestor_is_symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("junk-scanner enforces narrowed P1-2 cache tiers and child-manifest downgrade", async () => {
  const root = makeTempDir();
  try {
    // Create npm cache (safe, small -> full manifest) and cargo git checkouts (caution, manual)
    const npmCache = path.join(root, ".npm", "_cacache");
    fs.mkdirSync(npmCache, { recursive: true });
    fs.writeFileSync(path.join(npmCache, "entry1"), "hello world");

    const cargoGit = path.join(root, ".cargo", "git", "checkouts");
    fs.mkdirSync(cargoGit, { recursive: true });
    fs.writeFileSync(path.join(cargoGit, "repo.txt"), "local patch");

    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      exec: async (cmd) => {
        if (cmd === "ps") return { stdout: "launchd\n", stderr: "", code: 0 };
        if (cmd === "du") return { stdout: "8\t" + npmCache + "\n", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    const res = await scanJunk(makeBaseConfig(), deps);
    const npmItem = res.items.find((x) => x.categoryId === "pkg_npm")!;
    assert.ok(npmItem);
    assert.equal(npmItem.risk, "safe");
    assert.equal(npmItem.hasFullDescendantManifest, true);
    assert.equal(npmItem.authorizedTargets.length, 1);
    assert.equal(npmItem.defaultAction, "purge");

    const cargoItem = res.items.find((x) => x.categoryId === "pkg_cargo_git_checkouts")!;
    assert.ok(cargoItem);
    assert.equal(cargoItem.risk, "caution");
    assert.equal(cargoItem.isManualOnly, true);
    assert.equal(cargoItem.defaultAction, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("model-scanner handles symlink dedup, out-of-scope read-only, UsageEvidence, Ollama missing/partial", async () => {
  const root = makeTempDir();
  try {
    const modelsRoot = path.join(root, "Models");
    const realModel = path.join(modelsRoot, "llm", "Qwen4-Test");
    fs.mkdirSync(realModel, { recursive: true });
    fs.writeFileSync(path.join(realModel, "weights.bin"), "x".repeat(4096));

    const omlxModels = path.join(root, ".omlx", "models");
    fs.mkdirSync(omlxModels, { recursive: true });
    const omlxLink = path.join(omlxModels, "Qwen4-Test");
    fs.symlinkSync(realModel, omlxLink, process.platform === "win32" ? "junction" : "dir");

    // Out-of-scope symlink target
    const outsideModel = path.join(root, "external-drive", "OtherModel");
    fs.mkdirSync(outsideModel, { recursive: true });
    fs.writeFileSync(path.join(outsideModel, "m.bin"), "y".repeat(2048));
    const extLink = path.join(omlxModels, "OtherModel");
    fs.symlinkSync(outsideModel, extLink, process.platform === "win32" ? "junction" : "dir");

    // Recent Ollama partial blob (must NOT be safe)
    const blobsDir = path.join(root, ".ollama", "models", "blobs");
    fs.mkdirSync(blobsDir, { recursive: true });
    const partialPath = path.join(blobsDir, "sha256-abc-partial-0");
    fs.writeFileSync(partialPath, "partial");

    // Local Ollama manifest while ollama CLI is missing -> unknown + read-only
    const manifestsDir = path.join(root, ".ollama", "models", "manifests", "registry.ollama.ai");
    fs.mkdirSync(manifestsDir, { recursive: true });

    const deps = createDefaultCleanerDeps({
      // This fixture simulates macOS process and oMLX state on all CI hosts.
      platform: "darwin",
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      exec: async (cmd, args) => {
        if (cmd === "ps") return { stdout: "launchd\n", stderr: "", code: 0 };
        if (cmd === "ollama") return { stdout: "", stderr: "ENOENT", code: -1 };
        if (cmd === "du") return { stdout: "16\t" + (args[args.length - 1] ?? "") + "\n", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    const res = await scanModels(makeBaseConfig({ modelRoots: [modelsRoot] }), deps);

    const realEntry = res.items.find((m) => !m.isSymlink && m.modelKey === "llm/Qwen4-Test")!;
    const linkEntry = res.items.find((m) => m.isSymlink && m.modelKey === "Qwen4-Test")!;
    assert.ok(realEntry);
    assert.ok(linkEntry);
    assert.notEqual(realEntry.id, linkEntry.id);
    assert.equal(realEntry.dedupPrimary, true);
    assert.equal(linkEntry.dedupPrimary, false);
    assert.equal(realEntry.referencedBy.length, 1);
    assert.equal(realEntry.referencedBy[0].linkItemId, linkEntry.id);
    // Standalone ~/Models stays unknown + reference_only/unverified (Astra Round-2 P1-3)
    assert.equal(realEntry.usageState, "unknown");
    assert.deepEqual(realEntry.allowedActions, []);
    // Symlink allows unlink only
    assert.deepEqual(linkEntry.allowedActions, ["unlink"]);

    // Out-of-scope canonical owner flag
    const extEntry = res.items.find((m) => m.modelKey === "OtherModel")!;
    assert.ok(extEntry);
    assert.equal(extEntry.canonicalOwnerInScope, false);

    // Recent partial blob is NOT idle/safe
    const partialEntry = res.items.find((m) => m.isPartialBlob)!;
    assert.ok(partialEntry);
    assert.equal(partialEntry.usageState, "unknown");
    assert.deepEqual(partialEntry.allowedActions, []);

    // Missing ollama CLI -> unverified read-only item
    const ollamaUnv = res.items.find((m) => m.provider === "ollama" && !m.isPartialBlob)!;
    assert.ok(ollamaUnv);
    assert.equal(ollamaUnv.usageState, "unknown");
    assert.equal(ollamaUnv.usageEvidence, "unverified");
    assert.deepEqual(ollamaUnv.allowedActions, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot-store enforces cancel non-publish, per-scope TTL preservation, plan TTL clamping, and strips internal auth from public snapshot", async () => {
  const root = makeTempDir();
  try {
    const npmCache = path.join(root, ".npm", "_cacache");
    fs.mkdirSync(npmCache, { recursive: true });
    fs.writeFileSync(path.join(npmCache, "f1"), "data");

    let clock = Date.parse("2026-12-23T10:00:00.000Z");
    const store = new CleanerSnapshotStore({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      nowMs: () => clock,
      exec: async (cmd) => {
        if (cmd === "ps") return { stdout: "launchd\n", stderr: "", code: 0 };
        if (cmd === "ollama") return { stdout: "", stderr: "ENOENT", code: -1 };
        if (cmd === "df") {
          return {
            stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 1000000 500000 500000 50% /\n",
            stderr: "",
            code: 0,
          };
        }
        return { stdout: "4\t" + npmCache + "\n", stderr: "", code: 0 };
      },
    });

    const cfg = makeBaseConfig({ projectRoots: [] });
    const snap1 = await store.runScan(cfg);
    assert.ok(snap1.meta.scanId.startsWith("scan_"));

    // Public snapshot strips authorizedTargets/ancestorChain/allowedRootIdentity
    const pub = toPublicScanSnapshot(snap1);
    const pubJson = JSON.stringify(pub);
    assert.equal(pubJson.includes("authorizedTargets"), false);
    assert.equal(pubJson.includes("ancestorChain"), false);
    assert.equal(pubJson.includes("allowedRootIdentity"), false);
    assert.ok(pub.junk[0].authorizedTargetCount >= 1);

    // Advance clock 10 min and rescan ONLY junk -> new scanId, junk TTL refreshed, models TTL NOT extended!
    const oldModelsExp = snap1.meta.expiresAtByScope.models;
    clock += 10 * 60 * 1000;
    const snap2 = await store.runScan(cfg, ["junk"]);
    assert.notEqual(snap2.meta.scanId, snap1.meta.scanId);
    assert.equal(snap2.meta.expiresAtByScope.models, oldModelsExp);
    assert.notEqual(snap2.meta.expiresAtByScope.junk, snap1.meta.expiresAtByScope.junk);

    // Plan expiry clamped to earlier scope expiry (Astra Round-2 P1-4)
    clock = Date.parse("2026-12-23T10:14:00.000Z"); // models expires at 10:15 (1 min left < 5 min PLAN_TTL)
    const exp = computePlanExpiry(clock, ["junk", "models"], snap2);
    assert.equal(exp, Date.parse(oldModelsExp!));
    assert.ok(exp! - clock < PLAN_TTL_MS);

    // After scope expiry, computePlanExpiry returns null
    clock = Date.parse("2026-12-23T10:15:01.000Z");
    assert.equal(computePlanExpiry(clock, ["models"], snap2), null);
    assert.ok(computePlanExpiry(clock, ["junk"], snap2)! > clock);
    assert.equal(Date.parse(snap2.meta.expiresAtByScope.junk!), Date.parse("2026-12-23T10:10:00.000Z") + SNAPSHOT_SCOPE_TTL_MS);

    // Canceled scan MUST NOT overwrite latest snapshot
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(() => store.runScan(cfg, ["junk"], ctrl.signal), /AbortError/);
    assert.equal(store.getInternalSnapshot()?.meta.scanId, snap2.meta.scanId);

    // Config revision change invalidates snapshot
    assert.equal(store.invalidateIfConfigChanged("rev-2"), true);
    assert.equal(store.getInternalSnapshot(), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parsers and ConcurrencyTracker work accurately", async () => {
  const df = parseDfOutput(
    "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 1000 400 600 40% /System/Volumes/Data\n"
  );
  assert.ok(df);
  assert.equal(df.totalBytes, 1000 * 1024);
  assert.equal(df.availableBytes, 600 * 1024);
  assert.equal(df.mountPoint, "/System/Volumes/Data");

  const ollamaList = parseOllamaList(
    "NAME            ID              SIZE      MODIFIED\nqwen3:32b       abcdef123456    19 GB     2 days ago\n"
  );
  assert.equal(ollamaList.length, 1);
  assert.equal(ollamaList[0].name, "qwen3:32b");
  assert.equal(ollamaList[0].digest, "abcdef123456");

  const ollamaPs = parseOllamaPs(
    "NAME         ID              SIZE     PROCESSOR    UNTIL\nqwen3:32b    abcdef123456    21 GB    100% GPU     4 minutes from now\n"
  );
  assert.equal(ollamaPs.has("qwen3:32b"), true);

  const tracker = new ConcurrencyTracker(2);
  const trackedExec = createExecWithTracker(tracker);
  await Promise.all([
    trackedExec(process.execPath, ["-e", "setTimeout(()=>{},20)"]),
    trackedExec(process.execPath, ["-e", "setTimeout(()=>{},20)"]),
    trackedExec(process.execPath, ["-e", "setTimeout(()=>{},20)"]),
  ]);
  assert.ok(tracker.peak <= 2);
});

test("deep new file added after scan is preserved by manifest-only directory purge (Astra Round-2 P0-2)", async () => {
  const root = makeTempDir();
  try {
    const npmCache = path.join(root, ".npm", "_cacache");
    const subB = path.join(npmCache, "A", "B");
    fs.mkdirSync(subB, { recursive: true });
    const oldFile = path.join(subB, "old.log");
    fs.writeFileSync(oldFile, "old");

    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      exec: async (cmd) => {
        if (cmd === "ps") return { stdout: "launchd\n", stderr: "", code: 0 };
        return { stdout: "4\t" + npmCache + "\n", stderr: "", code: 0 };
      },
    });
    const res = await scanJunk(makeBaseConfig(), deps);
    const npmItem = res.items.find((x) => x.categoryId === "pkg_npm")!;
    assert.ok(npmItem);
    assert.equal(npmItem.hasFullDescendantManifest, true);

    // Add a brand new important file deeply inside A/B after scan!
    const newImportant = path.join(subB, "important-new-data.db");
    fs.writeFileSync(newImportant, "precious");

    const pr = await purgeVerifiedDirectoryByManifest(npmItem.authorizedTargets[0], [], []);
    assert.equal(pr.ok, false);
    assert.equal(pr.errorCode, "UNAUTHORIZED_DESCENDANT");
    // The new file AND its enclosing dir MUST remain completely intact!
    assert.equal(fs.existsSync(newImportant), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Trash permission denied never downgrades to permanent delete (Astra Round-2)", async () => {
  const root = makeTempDir();
  try {
    const proj = path.join(root, "coding", "app");
    fs.mkdirSync(path.join(proj, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(proj, "package.json"), '{"name":"app"}');
    fs.writeFileSync(path.join(proj, "node_modules", "pkg", "index.js"), "keep");

    const deps = createDefaultCleanerDeps({
      homeDir: root,
      cwd: path.join(root, "devdock-self"),
      trashFn: async () => ({
        ok: false,
        errorCode: "TRASH_PERMISSION_DENIED",
        errorMessage: "Operation not permitted",
      }),
    });
    const depRes = await scanDependencies(
      makeBaseConfig({ projectRoots: [path.join(root, "coding")] }),
      deps
    );
    const nm = depRes.items.find((x) => x.artifactKind === "node_modules")!;
    assert.ok(nm);

    const execRes = await executePlanTarget(
      {
        itemId: nm.id,
        scope: "dependencies",
        name: nm.name,
        path: nm.path,
        realPath: nm.realPath,
        action: "trash",
        risk: nm.risk,
        estimatedBytes: nm.scannedBytes,
        authorizedTargets: nm.authorizedTargets,
        warnings: [],
      },
      makeBaseConfig({ projectRoots: [path.join(root, "coding")] }),
      deps
    );
    assert.equal(execRes.status, "failed");
    assert.equal(execRes.errorCode, "TRASH_PERMISSION_DENIED");
    assert.equal(fs.existsSync(path.join(proj, "node_modules", "pkg", "index.js")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reprobeModelTarget blocks same-name Ollama model when digest changes", async () => {
  const deps = createDefaultCleanerDeps({
    homeDir: os.tmpdir(),
    cwd: os.tmpdir(),
    exec: async (cmd, args) => {
      if (cmd === "ollama" && args[0] === "list") {
        return {
          stdout: "NAME       ID             SIZE     MODIFIED\nqwen3:32b  999999newdig   19 GB    1 min ago\n",
          stderr: "",
          code: 0,
        };
      }
      if (cmd === "ollama" && args[0] === "ps") {
        return { stdout: "NAME ID SIZE PROCESSOR UNTIL\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  const live = await reprobeModelTarget(
    { provider: "ollama", modelKey: "qwen3:32b", modelDigest: "111111olddig" },
    deps
  );
  assert.equal(live.digestMismatch, true);
  assert.equal(live.usageState, "unknown");
});

test("verifyAuthorizedTarget blocks directory replaced after scan with same path", async () => {
  const root = makeTempDir();
  try {
    const allowed = path.join(root, "coding");
    const target = path.join(allowed, "app", "node_modules");
    fs.mkdirSync(target, { recursive: true });
    const rootId = await captureFileIdentity(allowed);
    const anc = await captureAncestorChain(allowed, target);
    const id1 = await captureFileIdentity(target);
    assert.ok(rootId && anc.ok && id1);

    // Replace target directory with fresh directory at exact same path
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });

    const verify = await verifyAuthorizedTarget(
      {
        targetId: "t1",
        path: target,
        realPath: target,
        allowedRootPath: allowed,
        allowedRootIdentity: rootId,
        identity: id1,
        ancestorChain: anc.chain,
        scannedBytes: 0,
        hasFullDescendantManifest: false,
      },
      [],
      []
    );
    assert.equal(verify.ok, false);
    assert.equal(verify.errorCode, "CHANGED_AFTER_SCAN");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CleanerCoordinator enforces preview conflict dedup, batch plan consumption, move-to-trash invalidating legacy trash, mixed-batch rejection, and crash recovery", async () => {
  const root = makeTempDir();
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new Store(path.join(dataDir, "test.db"));
  try {
    // Seed an interrupted running job to test startup crash recovery
    store.createCleanupRun({
      runId: "run_stale",
      source: "cleaner",
      startedAt: new Date().toISOString(),
      totalTargets: 1,
    });

    const projectsRoot = path.join(root, "coding");
    const repo = path.join(projectsRoot, "old-app");
    fs.mkdirSync(path.join(repo, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"old-app"}');
    fs.writeFileSync(path.join(repo, "node_modules", "x", "a.js"), "1");

    const trashDir = path.join(root, ".Trash");
    fs.mkdirSync(trashDir, { recursive: true });
    fs.writeFileSync(path.join(trashDir, "trashed.txt"), "bye");

    const trashedPaths: string[] = [];
    let cfg = makeBaseConfig({ projectRoots: [projectsRoot] });

    const coordinator = new CleanerCoordinator(
      () => cfg,
      (next) => {
        cfg = next;
        return next;
      },
      store,
      {
        homeDir: root,
        cwd: path.join(root, "devdock-self"),
        trashFn: async (p) => {
          trashedPaths.push(p);
          return { ok: true };
        },
        exec: async (cmd, args) => {
          if (cmd === "ps") return { stdout: "launchd\n", stderr: "", code: 0 };
          if (cmd === "ollama") return { stdout: "", stderr: "ENOENT", code: -1 };
          if (cmd === "df") {
            return {
              stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 1000000 500000 500000 50% /\n",
              stderr: "",
              code: 0,
            };
          }
          if (cmd === "du") return { stdout: "8\t" + (args[args.length - 1] ?? "") + "\n", stderr: "", code: 0 };
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );

    // Verify crash recovery marked run_stale as interrupted
    const hist0 = coordinator.getHistory();
    assert.equal(hist0.runs[0].status, "interrupted");

    // Legacy trash scan succeeds
    await coordinator.scanLegacyCaches();
    // Mixed legacy batch containing trash + user_logs MUST reject (400)
    await assert.rejects(
      () => coordinator.cleanLegacyCaches(["user_logs", "trash"]),
      CleanerBadRequestError
    );

    // Run new full scan
    const snap = await coordinator.getSnapshotStore().runScan(cfg);
    const projItem = snap.projects.find((p) => p.name === "old-app")!;
    const nmItem = snap.dependencies.find((d) => d.artifactKind === "node_modules")!;
    const trashItem = snap.junk.find((j) => j.categoryId === "trash")!;
    assert.ok(projItem && nmItem && trashItem);

    // Mixing empty-trash with normal item in preview MUST reject (400)
    await assert.rejects(
      () =>
        coordinator.createPreview({
          scanId: snap.meta.scanId,
          items: [{ id: nmItem.id }, { id: trashItem.id, action: "empty-trash" }],
        }),
      CleanerBadRequestError
    );

    // Selecting both project and inner node_modules deduplicates via covered_by_parent
    const overlapPlan = await coordinator.createPreview({
      scanId: snap.meta.scanId,
      items: [{ id: projItem.id }, { id: nmItem.id }],
    });
    assert.equal(overlapPlan.resolvedTargets.length, 1);
    assert.equal(overlapPlan.skippedConflicts.some((c) => c.reason === "covered_by_parent"), true);

    // Execute plan -> move-to-trash succeeds & invalidates legacy trash snapshot!
    const started = coordinator.startCleanJob(overlapPlan.planId, true);
    // Resubmitting same planId MUST throw 409
    assert.throws(() => coordinator.startCleanJob(overlapPlan.planId, true), CleanerConflictError);

    // Wait for async job completion
    let job = coordinator.getJob(started.jobId);
    for (let i = 0; i < 40 && job.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 25));
      job = coordinator.getJob(started.jobId);
    }
    assert.equal(job.status, "completed");
    assert.deepEqual(trashedPaths, [projItem.path]);

    // Move-to-trash MUST have invalidated legacy trash snapshot -> 409!
    await assert.rejects(
      () => coordinator.cleanLegacyCaches(["trash"]),
      CleanerConflictError
    );

    // History records trashedEstimatedBytes separately from purgedEstimatedBytes
    const hist1 = coordinator.getHistory();
    assert.equal(hist1.totalPurgedEstimatedBytes, 0);
    assert.ok(hist1.totalTrashedEstimatedBytes > 0);

    // Config change invalidates snapshots
    const prevRev = cfg.configRevision;
    coordinator.updateConfig({ staleThresholdDays: 60 });
    assert.notEqual(cfg.configRevision, prevRev);
    assert.equal(coordinator.getSnapshotStore().getInternalSnapshot(), null);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DashboardServer serves /api/cleaner/* routes with CSP, auth checks, and history CRUD", async () => {
  const prevDir = process.env.CLAUDEBAN_DATA_DIR;
  const tmpDir = makeTempDir("cg-cleaner-api-");
  process.env.CLAUDEBAN_DATA_DIR = tmpDir;

  const cfg = getDefaultConfig();
  cfg.proxyPort = 0;
  cfg.dashboardPort = 0;
  cfg.cleaner = makeBaseConfig({ projectRoots: [], modelRoots: [] });
  const store = new Store(path.join(tmpDir, "test.db"));
  const mihomo = new MihomoClient(cfg, { kind: "tcp", baseUrl: "http://127.0.0.1:1" });
  const exitIpProber = new ExitIpProber(cfg, async () => ({
    ip: "198.51.100.1",
    countryCode: "JP",
    country: "Japan",
    city: "Tokyo",
    isp: "Test",
    source: "mock",
    checkedAt: new Date().toISOString(),
  }));
  const guard = new GuardEngine(cfg);
  const notifier = new MacNotifier(false);
  const watchdog = new Watchdog(cfg, mihomo, exitIpProber, guard, store, notifier);
  const proxyServer = new GateProxyServer(cfg, guard, store, notifier);
  const dash = new DashboardServer({ config: cfg, mihomo, guard, store, proxyServer, watchdog });

  try {
    const port = await dash.start(0);
    const base = `http://127.0.0.1:${port}`;

    const ovRes = await fetch(`${base}/api/cleaner/overview`);
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as { snapshot: unknown; historySummary: { totalRuns: number } };
    assert.equal(ov.snapshot, null);
    assert.equal(ov.historySummary.totalRuns, 0);

    const cfgRes = await fetch(`${base}/api/cleaner/config`);
    assert.equal(cfgRes.status, 200);
    const curCfg = (await cfgRes.json()) as CleanerConfig;
    assert.equal(curCfg.staleThresholdDays, 90);

    const putRes = await fetch(`${base}/api/cleaner/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ staleThresholdDays: 60 }),
    });
    assert.equal(putRes.status, 200);
    const updatedCfg = (await putRes.json()) as CleanerConfig;
    assert.equal(updatedCfg.staleThresholdDays, 60);

    for (const action of ["clean", "empty-trash"]) {
      for (const confirm of ["false", 1, {}, true]) {
        const response = await fetch(`${base}/api/cleaner/${action}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ planId: "missing", scanId: "missing", confirm }),
        });
        assert.equal(response.status, confirm === true ? 409 : 400);
      }
    }

    const histDel = await fetch(`${base}/api/cleaner/history`, { method: "DELETE" });
    assert.equal(histDel.status, 200);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="tab-cleaner"'));
    assert.ok(html.includes('id="cln-treemap-svg"'));
  } finally {
    await dash.stop();
    store.close();
    if (prevDir === undefined) delete process.env.CLAUDEBAN_DATA_DIR;
    else process.env.CLAUDEBAN_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function cleanupFixture(t: test.TestContext) {
  const home = makeTempDir();
  const db = new Store(":memory:");
  t.after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  let config = makeBaseConfig();
  let now = Date.now();
  const coordinator = new CleanerCoordinator(() => config, next => config = next, db, {
    homeDir: home, cwd: path.join(home, "self"), nowMs: () => now,
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  });
  const scan = () => coordinator.getSnapshotStore().runScan(config, ["junk"]);
  const write = (relative: string, content = "fixture") => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const finish = async (jobId: string) => {
    const job = coordinator.getJob(jobId);
    for (let i = 0; i < 200 && job.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.notEqual(job.status, "running");
    return job;
  };
  return { coordinator, scan, write, db, finish, expire: () => { now += SNAPSHOT_SCOPE_TTL_MS + 1; } };
}

test("empty trash preserves files added and edited inside a scanned directory", async t => {
  const { coordinator, write, scan, finish } = cleanupFixture(t);
  const old = write(".Trash/folder/sub/old");
  const edited = write(".Trash/folder/sub/edited");
  const snap = await scan();
  const added = write(".Trash/folder/sub/new");
  fs.appendFileSync(edited, "changed");
  const job = await finish(coordinator.startEmptyTrashJob(snap.meta.scanId, true).jobId);
  assert.equal(fs.existsSync(added), true);
  assert.equal(fs.existsSync(edited), true);
  assert.equal(fs.existsSync(old), false);
  assert.equal(job.status, "partial");
  assert.equal(coordinator.getHistory().totalPurgedEstimatedBytes, 0);
});

test("legacy cache cleaning uses only scanned descendants and consumes snapshots", async t => {
  const { coordinator, write, expire } = cleanupFixture(t);
  const old = write("Library/Logs/app/log");
  await coordinator.scanLegacyCaches();
  const added = write("Library/Logs/app/new");
  const result = await coordinator.cleanLegacyCaches(["user_logs"]);
  assert.equal(fs.existsSync(added), true);
  assert.equal(fs.existsSync(old), false);
  assert.equal(result.ok, false);
  await assert.rejects(coordinator.cleanLegacyCaches(["user_logs"]), CleanerConflictError);
  await coordinator.scanLegacyCaches();
  expire();
  await assert.rejects(coordinator.cleanLegacyCaches(["user_logs"]), CleanerConflictError);
  assert.equal(fs.existsSync(added), true);
});

test("rescan retires old plans and ignored items cannot enter new plans", async t => {
  const { coordinator, write, scan } = cleanupFixture(t);
  const file = write(".npm/_cacache/test");
  const first = await scan();
  const items = [{ id: first.junk[0].id }];
  const plan = await coordinator.createPreview({ scanId: first.meta.scanId, items });
  const next = await scan();
  assert.throws(() => coordinator.startCleanJob(plan.planId, true), CleanerConflictError);
  coordinator.setIgnored(next.meta.scanId, items[0].id, true);
  const ignored = await scan();
  assert.ok(ignored.junk[0].isIgnored);
  await assert.rejects(coordinator.createPreview({ scanId: ignored.meta.scanId, items }), CleanerBadRequestError);
  assert.ok(fs.existsSync(file));
});

test("legacy scan is exclusive and a second view cannot silently change a confirmed selection", async t => {
  const { coordinator, write } = cleanupFixture(t);
  const keep = write(".Trash/old");
  const scanning = coordinator.scanLegacyCaches();
  assert.throws(() => coordinator.startScanJob(["junk"]), CleanerConflictError);
  await assert.rejects(coordinator.scanLegacyCaches(), CleanerConflictError);
  const first = await scanning;
  const added = write(".Trash/new");
  const latest = await coordinator.scanLegacyCaches();
  assert.notEqual(first[0].scanId, latest[0].scanId);
  await assert.rejects(coordinator.cleanLegacyCaches(["trash"], first[0].scanId), CleanerConflictError);
  assert.ok(fs.existsSync(keep) && fs.existsSync(added));
});

test("audit startup failure leaves files intact and releases the cleanup lock", async t => {
  const { coordinator, db, write, scan, finish } = cleanupFixture(t);
  const keep = write(".Trash/keep");
  const snap = await scan();
  const failure = t.mock.method(db, "createCleanupRun", () => { throw new Error("fixture database full"); });
  const started = coordinator.startEmptyTrashJob(snap.meta.scanId, true);
  assert.throws(() => coordinator.clearHistory(), CleanerConflictError);
  const result = await finish(started.jobId);
  assert.equal(result.status, "failed");
  assert.match(result.error!, /database full/);
  assert.ok(fs.existsSync(keep));
  failure.mock.restore();
  assert.equal((await finish(coordinator.startScanJob(["junk"]).jobId)).status, "completed");
});

test("incomplete trash manifests and canceled purges preserve unconfirmed files", async t => {
  const { coordinator, write, scan } = cleanupFixture(t);
  const nested = write(".Trash/dir/a/b/c/d/e/f/g/keep");
  const file = write(".npm/_cacache/package/keep");
  const snap = await scan();
  assert.throws(() => coordinator.startEmptyTrashJob(snap.meta.scanId, true), CleanerBadRequestError);
  const npm = snap.junk.find(j => j.categoryId === "pkg_npm")!;
  const result = await purgeVerifiedDirectoryByManifest(npm.authorizedTargets[0], [], [], AbortSignal.abort());
  assert.equal(result.errorCode, "CANCELED");
  assert.ok(fs.existsSync(file) && fs.existsSync(nested));
});

test("custom exclusions can be removed while built-in protections remain", t => {
  const { coordinator, write } = cleanupFixture(t);
  const file = write("protected/example");
  const saved = coordinator.updateConfig({ excludePaths: [file] });
  assert.ok(saved.excludePaths.includes(file));
  assert.throws(() => coordinator.updateConfig({ excludePaths: ["relative"] }), CleanerBadRequestError);
  assert.ok(coordinator.getCurrentConfig().excludePaths.includes(file));
  const next = coordinator.updateConfig({ excludePaths: [] });
  assert.ok(!next.excludePaths.includes(file));
  assert.ok(next.excludePaths.length > 0);
});
