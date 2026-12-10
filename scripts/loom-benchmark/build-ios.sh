#!/usr/bin/env bash
set -euo pipefail
: "${1:?Artifact directory is required}"
mkdir -p "$1"
output=$(cd "$1" && pwd)
cd "$GITHUB_WORKSPACE"

export KINESYNC_RENDERER=loom KINESYNC_ISOLATED_LYRICS_LAB=0 KINESYNC_IOS_BUILD_KIND=release
export EXPO_NO_TELEMETRY=1 RUST_PREBUILT_DIR="$RUNNER_TEMP/loom-release-rust"
export CI_EVIDENCE_DIR="$output" CARGO_TARGET_DIR="$RUNNER_TEMP/loom-release-cargo"
unset SKIP_BUNDLING EXPO_PUBLIC_LYRICS_LAB
unset EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA
toolchain=$(node -p 'require("./scripts/ios-dev-ci/config.json").rust.toolchain')
target=$(node -p 'require("./scripts/ios-dev-ci/config.json").rust.target')
derivation="$RUNNER_TEMP/loom-release-derived"
{
  git rev-parse HEAD
  node --version
  npm --version
  pod --version
  xcodebuild -version
  xcrun --sdk iphoneos --show-sdk-version
  xcrun --sdk iphoneos --show-sdk-build-version
  shasum -a 256 ExpoLyrics/package-lock.json vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz
} > "$output/build-info.txt" 2>&1
[[ $(xcrun --sdk iphoneos --show-sdk-version) == 27.* ]]
(
  cd ExpoLyrics
  npm ci --ignore-scripts --legacy-peer-deps=false --strict-peer-deps --no-audit --no-fund
) 2>&1 | tee "$output/npm.log"

(
  cd ExpoLyrics
  npm run typecheck
  # The app's test harness expects stock React Native modules.
  KINESYNC_RENDERER=fabric npm test
  node --test scripts/check-device-diagnostics.cjs
) 2>&1 | tee "$output/app-checks.log"

# Catch full-app Loom compiler failures before building Rust or Xcode targets.
diagnostics_sha=$(git rev-parse HEAD)
[[ $diagnostics_sha =~ ^[a-f0-9]{40}$ ]]
export EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS=1 EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA="$diagnostics_sha"
bundle_check="$RUNNER_TEMP/loom-release-bundle-check"
mkdir -p "$bundle_check/assets"
(
  cd ExpoLyrics
  node scripts/loom-compiler-check.cjs
  node node_modules/expo/bin/cli export:embed \
    --entry-file node_modules/expo-router/entry.js --platform ios --dev false --minify false \
    --bundle-output "$bundle_check/main.jsbundle" --assets-dest "$bundle_check/assets"
  test -s "$bundle_check/main.jsbundle"
  grep -Fq 'Export diagnostics' "$bundle_check/main.jsbundle"
  grep -Fq "$diagnostics_sha" "$bundle_check/main.jsbundle"
) 2>&1 | tee "$output/production-bundle-check.log"

rustup toolchain install "$toolchain" --profile minimal --target "$target" --component llvm-tools-preview 2>&1 | tee "$output/rust-toolchain.log"
export RUST_DEVICE_KEY
RUST_DEVICE_KEY=$(node scripts/ios-dev-ci/ci.cjs rust-key)
bash scripts/ios-dev-ci/build-rust-device.sh 2>&1 | tee "$output/rust.log"
node scripts/ios-dev-ci/rust-device.cjs validate

cd ExpoLyrics
test ! -e ios
node node_modules/react-native-loom/bin/loom.js validate 2>&1 | tee "$output/loom-validate.log"
node node_modules/expo/bin/cli prebuild --platform ios --no-install \
  --template expo-template-bare-minimum@58.0.35 \
  --skip-dependency-update expo,react,react-native,expo-status-bar 2>&1 | tee "$output/prebuild.log"
grep -Fq 'Loom.react_native_path' ios/Podfile
node -e 'const p=require("./ios/Podfile.properties.json"); if (p["loom.renderer"] !== "true" || p["loom.compileFromSource"] !== "true") throw Error("Loom source pods disabled")'

# The generated production project omits the native development launcher/menu.
python3 - <<'PY'
from pathlib import Path
import re

path = Path('ios/Podfile')
source = path.read_text()
source, count = re.subn(
    r'(?m)^( +)use_expo_modules![ \t]*$',
    r"\1use_expo_modules!(exclude: ['expo-dev-client', 'expo-dev-launcher', 'expo-dev-menu', 'expo-dev-menu-interface'])",
    source,
)
if count != 1:
    raise SystemExit('Expected exactly one generated use_expo_modules! declaration')
path.write_text(source)
PY
cp ios/Podfile ios/Podfile.properties.json "$output/"
(cd ios && pod install) 2>&1 | tee "$output/pods.log"
cp ios/Podfile.lock "$output/"
grep -Fq ".loom/react-native" ios/Podfile.lock
if grep -iEq '^[[:space:]]*- (expo-dev-client|expo-dev-launcher|expo-dev-menu|EXDevLauncher|EXDevMenu)([[:space:]/(:]|$)' ios/Podfile.lock; then
  echo 'Development client pods must be absent from the production build.' >&2
  exit 1
fi
test -s node_modules/.loom/react-native/.loom-stamp.json
cp node_modules/.loom/react-native/.loom-stamp.json "$output/loom-materialization.json"

workspaces=(ios/*.xcworkspace)
projects=(ios/*.xcodeproj)
[[ ${#workspaces[@]} == 1 && -d "${workspaces[0]}" && ${#projects[@]} == 1 && -d "${projects[0]}" ]]
scheme=$(basename "${projects[0]}" .xcodeproj)
xcodebuild -workspace "${workspaces[0]}" -scheme "$scheme" -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath "$derivation" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_STYLE=Manual \
  DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= PROVISIONING_PROFILE= \
  EXPANDED_CODE_SIGN_IDENTITY= COMPILER_INDEX_STORE_ENABLE=NO build 2>&1 | tee "$output/xcodebuild.log"

apps=("$derivation"/Build/Products/Release-iphoneos/*.app)
[[ ${#apps[@]} == 1 && -d "${apps[0]}" ]]
app=${apps[0]}
test -s "$app/main.jsbundle"
test ! -e "$app/embedded.mobileprovision"
test ! -e "$app/_CodeSignature"
binary=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Info.plist")
xcrun lipo -archs "$app/$binary" | tee -a "$output/build-info.txt"
[[ $(xcrun lipo -archs "$app/$binary") == arm64 ]]
xcrun nm "$app/$binary" > "$output/app-nm.txt"
grep -Eq '[[:space:]]_kr_abi_version$' "$output/app-nm.txt"
/usr/libexec/PlistBuddy -c 'Print :Loom:jsRenderer' "$app/Info.plist" | grep -qx true

stage="$RUNNER_TEMP/loom-release-package"
mkdir -p "$stage/Payload"
ditto "$app" "$stage/Payload/$(basename "$app")"
ipa="$output/KineSync-Loom-phone-diagnostics-v2-unsigned-release.ipa"
ditto -c -k --sequesterRsrc --keepParent "$stage/Payload" "$ipa"
python3 - "$ipa" "$app/main.jsbundle" <<'PY' > "$output/ipa-verification.json"
import hashlib
import json
import os
from pathlib import Path
import sys
from zipfile import ZipFile

ipa, app_bundle = map(Path, sys.argv[1:])
with ZipFile(ipa) as archive:
    assert archive.testzip() is None
    entries = [name for name in archive.namelist()
               if name.count('/') == 2 and name.startswith('Payload/') and name.endswith('.app/main.jsbundle')]
    assert len(entries) == 1, entries
    data = archive.read(entries[0])
    assert data == app_bundle.read_bytes()
    # Hermes magic is emitted by the Release Xcode bundle phase.
    assert data[:8] == bytes.fromhex('c61fbc03c103191f'), 'Packaged bundle is not Hermes bytecode'
    assert b'loomRenderer' in data, 'Packaged bundle is missing the Loom renderer marker'
    assert b'Export diagnostics' in data and os.environ['EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA'].encode('ascii') in data
    print(json.dumps({'configuration': 'Release', 'entry': entries[0], 'bytes': len(data),
                      'sha256': hashlib.sha256(data).hexdigest(), 'hermes_bytecode': True}, indent=2))
PY
(cd "$output" && shasum -a 256 "$(basename "$ipa")" > KineSync-Loom-phone-diagnostics-v2-unsigned-release.sha256)
