import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverMihomoEndpoint } from "../src/mihomo.js";
import { getDefaultConfig } from "../src/config.js";

test("Verge Windows pipe works with disabled TCP and preserves explicit controllers", { skip: process.platform !== "win32" }, () => {
  const previous = process.env.APPDATA;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devdock-verge-"));
  try {
    process.env.APPDATA = dir;
    const verge = path.join(dir, "io.github.clash-verge-rev.clash-verge-rev");
    fs.mkdirSync(verge);
    const pipe = "\\\\.\\pipe\\verge-mihomo";
    const config = getDefaultConfig();
    assert.equal(discoverMihomoEndpoint(config).kind, "tcp");
    fs.writeFileSync(path.join(verge, "clash-verge.yaml"), "external-controller: ''\r\nexternal-controller-pipe: " + pipe + "\r\n");
    assert.equal(discoverMihomoEndpoint(config).socketPath, pipe);
    config.mihomoTcpUrl = "http://127.0.0.1:9123";
    assert.equal(discoverMihomoEndpoint(config).baseUrl, config.mihomoTcpUrl);
  } finally {
    if (previous === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previous;
    fs.rmSync(dir, { recursive: true });
  }
});
