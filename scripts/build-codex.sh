#!/bin/bash
set -eu
# Keep the macOS 14 SwiftUI module separate so the network utility still runs on 13.
swiftc -swift-version 5 -target "$1-apple-macos14.0" -emit-library -module-name GateCodex \
  macos/Codex/*.swift -o "$2/GateCodex.dylib"
cp macos/Codex/LICENSE "$2/Codex-LICENSE"
