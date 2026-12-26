import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CacheCategoryInfo } from "../system-optimizer.js";
import { purgeVerifiedDirectoryByManifest, verifyAuthorizedTarget } from "./executor.js";
import { captureDescendantManifest } from "./junk-scanner.js";
import { captureFileIdentity, safeRealpath, stableItemId } from "./size-utils.js";
import type { AuthorizedTarget } from "./types.js";

interface LegacyCategorySpec {
  id: string;
  label: string;
  description: string;
  resolvePaths: (home: string) => Promise<string[]>;
}

const LEGACY_EXCLUDED_PREFIXES = ["com.apple.", "com.claudeban."];
const LEGACY_EXCLUDED_NAMES = new Set([
  "cloudkit",
  "geoservices",
  "familycircle",
  "wetype",
  "google",
  "microsoft edge",
  "com.microsoft.edgemac",
  "tabbit",
  "bravesoftware",
  "arc",
  "homebrew",
  "pip",
  "typescript",
  "node-gyp",
]);

export function getLegacyCacheSpecs(): LegacyCategorySpec[] {
  return [
    {
      id: "user_logs",
      label: "用户应用日志",
      description: "清理 ~/Library/Logs 下积攒的历史运行日志",
      resolvePaths: async (home) => [path.join(home, "Library/Logs")],
    },
    {
      id: "browser_caches",
      label: "浏览器缓存",
      description: "Chrome、Edge、Tabbit、Brave 等浏览器本地缓存（不影响登录与书签）",
      resolvePaths: async (home) => {
        const c = path.join(home, "Library/Caches");
        return [
          path.join(c, "Google/Chrome"),
          path.join(c, "Microsoft Edge"),
          path.join(c, "com.microsoft.edgemac"),
          path.join(c, "Tabbit"),
          path.join(c, "BraveSoftware"),
        ];
      },
    },
    {
      id: "dev_caches",
      label: "开发工具缓存",
      description: "npm、Homebrew、pip、TypeScript 与 node-gyp 编译缓存",
      resolvePaths: async (home) => [
        path.join(home, ".npm/_cacache"),
        path.join(home, "Library/Caches/Homebrew"),
        path.join(home, "Library/Caches/pip"),
        path.join(home, "Library/Caches/typescript"),
        path.join(home, "Library/Caches/node-gyp"),
      ],
    },
    {
      id: "app_caches",
      label: "第三方软件缓存",
      description: "~/Library/Caches 下非苹果系统的第三方 App 临时缓存",
      resolvePaths: async (home) => {
        const cachesDir = path.join(home, "Library/Caches");
        try {
          const entries = await fs.promises.readdir(cachesDir, { withFileTypes: true });
          const out: string[] = [];
          for (const ent of entries) {
            const lower = ent.name.toLowerCase();
            if (LEGACY_EXCLUDED_PREFIXES.some((p) => lower.startsWith(p))) continue;
            if (LEGACY_EXCLUDED_NAMES.has(lower)) continue;
            out.push(path.join(cachesDir, ent.name));
          }
          return out;
        } catch {
          return [];
        }
      },
    },
    {
      id: "trash",
      label: "废纸篓",
      description: "清空 ~/.Trash 中已删除的文件",
      resolvePaths: async (home) => [path.join(home, ".Trash")],
    },
  ];
}

export interface LegacyCategorySnapshot {
  scanId: string;
  skipped: number;
  capturedAtMs: number;
  targets: AuthorizedTarget[];
}

export async function collectLegacyCaches(home: string, now: () => number = Date.now) {
  const homeReal = await safeRealpath(home);
  if (!homeReal) throw new Error("无法读取用户目录");
  const snapshots = new Map<string, LegacyCategorySnapshot>();
  const categories: CacheCategoryInfo[] = [];
  const scanId = randomUUID();
  const capturedAtMs = now();
  for (const spec of getLegacyCacheSpecs()) {
    const paths: string[] = [];
    const targets: AuthorizedTarget[] = [];
    let sizeBytes = 0, fileCount = 0, skipped = 0;
    const deadline = Date.now() + 2500;
    for (const p of await spec.resolvePaths(home)) {
      if (Date.now() > deadline) { skipped++; break; }
      const whole = spec.id === "app_caches";
      const root = whole ? path.dirname(p) : p;
      const identity = await captureFileIdentity(p);
      if (!identity) continue;
      const expected = path.join(homeReal, path.relative(home, p));
      const rootIdentity = whole ? await captureFileIdentity(root) : identity;
      if (rootIdentity?.kind !== "directory" || identity.kind === "symlink" || await safeRealpath(p) !== expected) {
        skipped++;
        continue;
      }
      paths.push(p);
      let names: string[];
      try {
        names = whole ? [path.basename(p)] : await fs.promises.readdir(root);
      } catch {
        skipped++;
        continue;
      }
      for (const name of names) {
        if (Date.now() > deadline) { skipped++; break; }
        const child = path.join(root, name);
        const manifest = await captureDescendantManifest(child, undefined, undefined, deadline);
        const entry = manifest.entries[0];
        if (!manifest.hasFullDescendantManifest || !entry ||
            entry.realPath !== path.join(homeReal, path.relative(home, child))) {
          skipped++;
          continue;
        }
        sizeBytes += manifest.sizeBytes;
        fileCount += manifest.entries.filter(e => e.identity.kind === "file").length;
        targets.push({
          targetId: stableItemId("legacy", entry.realPath),
          path: child, realPath: entry.realPath, identity: entry.identity,
          allowedRootPath: root, allowedRootIdentity: rootIdentity, ancestorChain: [],
          scannedBytes: manifest.sizeBytes,
          hasFullDescendantManifest: true, descendantManifest: manifest.entries,
        });
      }
    }
    snapshots.set(spec.id, { scanId, capturedAtMs, targets, skipped });
    categories.push({
      id: spec.id, label: spec.label, scanId, paths, sizeBytes, fileCount,
      description: spec.description + (skipped ? "（有未完整扫描的项目，已排除）" : ""),
    });
  }
  return { categories, snapshots };
}

export async function purgeLegacyCategory(
  snapshot: LegacyCategorySnapshot, protectedPaths: string[], hardDenyPaths: string[]
) {
  let freedBytes = 0, removedEntries = 0, errors = snapshot.skipped;
  for (const target of snapshot.targets) {
    const verified = await verifyAuthorizedTarget(target, protectedPaths, hardDenyPaths);
    if (!verified.ok) { errors++; continue; }
    try {
      if (target.identity.kind === "directory") {
        const result = await purgeVerifiedDirectoryByManifest(target, protectedPaths, hardDenyPaths);
        if (!result.ok) { errors++; continue; }
      } else {
        await fs.promises.unlink(target.path);
      }
      freedBytes += target.scannedBytes;
      removedEntries++;
    } catch {
      errors++;
    }
  }
  return { freedBytes, removedEntries, errors };
}
