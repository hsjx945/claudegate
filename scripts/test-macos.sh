#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
checks="$(mktemp -d "${TMPDIR:-/tmp}/claudegate-checks.XXXXXX")"
trap 'rm -rf "$checks"' EXIT
for source in tests/macos/*Checks.swift; do
  name="$(basename "$source" .swift)"
  echo "Running $name"
  case "$name" in
    NetworkPathChecks) sources=(macos/NetworkPathMonitor.swift) ;;
    ClaudeProcessChecks) sources=(macos/ClaudeProcesses.swift) ;;
    ResourceChecks|SyncChecks) sources=(-import-objc-header macos/ResourceArchive.h -larchive macos/ResourceStore.swift macos/GitHubBackup.swift macos/ResourceLibrary.swift) ;;
    *) sources=(macos/Codex/*.swift) ;;
  esac
  swiftc -swift-version 5 "${sources[@]}" "$source" -o "$checks/$name"
  "$checks/$name"
done
