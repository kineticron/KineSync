#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_WORKSPACE:?}"
: "${CI_EVIDENCE_DIR:?}"
: "${RUST_PREBUILT_DIR:?}"
: "${RUST_DEVICE_KEY:?}"
cd "$GITHUB_WORKSPACE"
export SDKROOT="$(xcrun --sdk iphoneos --show-sdk-path)"
TOOLCHAIN=$(node -p 'require("./scripts/ios-dev-ci/config.json").rust.toolchain')
TARGET=$(node -p 'require("./scripts/ios-dev-ci/config.json").rust.target')
PROFILE=$(node -p 'require("./scripts/ios-dev-ci/config.json").rust.profile')
[[ "$TARGET" == aarch64-apple-ios && "$PROFILE" == release ]]
# Override inherited identities, including for optimized development builds.
export KINESYNC_RUST_BUILD_KIND=$(node -p 'require("./scripts/ios-dev-ci/rust-device.cjs").effectiveRust().buildKind')
FEATURES=$(node -p 'require("./scripts/ios-dev-ci/rust-device.cjs").effectiveRust().features.join(",")')
# Bash 3.2 treats an empty array expansion as unset under nounset.
set -- "+${TOOLCHAIN}" build --locked --lib --manifest-path native/lyrics-renderer/Cargo.toml \
  --target "$TARGET" --profile "$PROFILE"
if [[ -n "$FEATURES" ]]; then set -- "$@" --features "$FEATURES"; fi
cargo "$@"
LIBRARY="${CARGO_TARGET_DIR}/${TARGET}/release/liblyrics_renderer.a"
[[ $(xcrun lipo -archs "$LIBRARY") == arm64 ]]
HEADERS="${RUNNER_TEMP}/kinesync-rust-device-headers"
mkdir -p "$HEADERS" "$RUST_PREBUILT_DIR"
cp native/lyrics-renderer/include/KineSyncLyrics.h "$HEADERS/KineSyncLyrics.h"
printf 'module KineSyncLyrics {\n  header "KineSyncLyrics.h"\n  export *\n}\n' > "$HEADERS/module.modulemap"
xcodebuild -create-xcframework -library "$LIBRARY" -headers "$HEADERS" \
  -output "$RUST_PREBUILT_DIR/KineSyncLyrics.xcframework"
# Seal inventories the archive with the pinned Rust LLVM reader.
node scripts/ios-dev-ci/rust-device.cjs seal
