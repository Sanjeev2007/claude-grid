#!/usr/bin/env bash
# Build the macOS notifier helper: media/notifier/Agent Grid.app
#   swiftc -> bundle layout -> Info.plist -> AppIcon.icns -> ad-hoc codesign
# Requires Xcode command line tools (swiftc, iconutil, codesign). The built
# bundle is committed, so users don't need to run this.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/native/AgentGridNotifier"
ICON_SRC="$ROOT/native/icon"
APP="$ROOT/media/notifier/Agent Grid.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# Universal binary (arm64 + x86_64), size-optimized.
for arch in arm64 x86_64; do
  swiftc -O -whole-module-optimization \
    -target "$arch-apple-macos11.0" \
    -o "$TMP/notifier-$arch" "$SRC/main.swift"
done
lipo -create -output "$APP/Contents/MacOS/agent-grid-notifier" "$TMP"/notifier-*
strip -x "$APP/Contents/MacOS/agent-grid-notifier"

cp "$SRC/Info.plist" "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null

swift "$ICON_SRC/make-icon.swift" "$TMP/AppIcon.iconset"
iconutil -c icns -o "$APP/Contents/Resources/AppIcon.icns" "$TMP/AppIcon.iconset"
cp "$TMP/AppIcon-1024.png" "$ICON_SRC/AppIcon-1024.png"

codesign --force --deep -s - "$APP"
codesign --verify --strict "$APP"
du -sh "$APP"
