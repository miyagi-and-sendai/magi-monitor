#!/bin/sh
set -eu
cd "$(dirname "$0")"
contents=MAGI.app/Contents
mkdir -p "$contents/MacOS" "$contents/Resources"
swiftc -parse-as-library -swift-version 5 -module-cache-path "${TMPDIR:-/private/tmp}/magi-swift-modules" -O MAGI.swift -o "$contents/MacOS/MAGI"
cp index.html server.mjs activity.mjs MAGI.icns "$contents/Resources/"
cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>MAGI</string>
<key>CFBundleIdentifier</key><string>io.github.miyagi-and-sendai.magi-monitor</string>
<key>CFBundleName</key><string>MAGI</string>
<key>CFBundleIconFile</key><string>MAGI</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$contents/Info.plist"
codesign --force --sign - MAGI.app
codesign --verify --strict MAGI.app
