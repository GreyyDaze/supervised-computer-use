#!/usr/bin/env bash
# Sign and notarize the Swift helper so macOS TCC grants survive upgrades.
# Requires an Apple Developer ID and an app-specific password. Nothing here
# can sign without those credentials; the script fails loudly instead.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BINARY="$ROOT/src/native/.build/release/SupervisedComputerUse"
ENTITLEMENTS="$ROOT/src/native/SupervisedComputerUse.entitlements.plist"
ZIP="$ROOT/src/native/.build/computer-use-core.zip"

: "${SIGNING_IDENTITY:?Set SIGNING_IDENTITY to 'Developer ID Application: ...'}"
: "${APPLE_ID:?Set APPLE_ID to your Apple ID email}"
: "${APPLE_TEAM_ID:?Set APPLE_TEAM_ID to your Team ID}"
: "${APPLE_APP_PASSWORD:?Set APPLE_APP_PASSWORD to an app-specific password}"

cd "$ROOT/src/native"
swift build -c release

echo "==> Signing $BINARY"
codesign --force --options runtime --timestamp \
  --entitlements "$ENTITLEMENTS" \
  --sign "$SIGNING_IDENTITY" "$BINARY"

echo "==> Verifying signature"
codesign --verify --deep --strict --verbose=2 "$BINARY"

echo "==> Packaging for notarization"
rm -f "$ZIP"
ditto -c -k --keepParent "$BINARY" "$ZIP"

echo "==> Submitting to notary service"
xcrun notarytool submit "$ZIP" \
  --apple-id "$APPLE_ID" \
  --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_APP_PASSWORD" \
  --wait

echo "==> Stapling ticket"
xcrun stapler staple "$BINARY"

echo "==> Final verification"
codesign --verify --deep --strict --verbose=2 "$BINARY"
spctl -a -t exec -vv "$BINARY" || true
echo "Done. Ship $BINARY with the notarization ticket stapled."
