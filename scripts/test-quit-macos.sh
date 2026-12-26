#!/usr/bin/env bash
# Run in a local graphical session after npm run build. Only target our own test process.
set -euo pipefail
cd "$(dirname "$0")/.."
probe="$(mktemp -d "${TMPDIR:-/tmp}/gate-quit.XXXXXX")"
name="GateQuitCheck$$"
bundle="$probe/$name.app/Contents"
mkdir -p "$bundle/MacOS"
trap 'if [[ -n "${pid:-}" ]]; then kill "$pid" 2>/dev/null || true; fi; rm -rf "$probe"' EXIT
cat >"$probe/main.swift" <<'SWIFT'
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.run()
SWIFT
swiftc "$probe/main.swift" -o "$bundle/MacOS/$name"
cat > "$bundle/Info.plist" <<PLIST
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.test.$name</string>
<key>CFBundleExecutable</key><string>$name</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
"$bundle/MacOS/$name" &
pid=$!
sleep 1
node --input-type=module - "$pid" "$name" <<'JS'
import assert from "node:assert/strict";
import {quitTargetApp} from "./dist/src/system-optimizer.js";
const pids = [Number(process.argv[2])], name = process.argv[3];
assert.equal((await quitTargetApp({name:"other-test",pids})).ok,false);
assert.equal((await quitTargetApp({name,pids})).ok,true);
JS
for _ in {1..30}; do
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid"
    unset pid
    echo "PASS: mismatched PID refused and test application exited normally"
    exit 0
  fi
  sleep .1
done
exit 1
