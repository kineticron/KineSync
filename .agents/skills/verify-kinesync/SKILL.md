---
name: verify-kinesync
description: Drive the real KineSync Rust renderer offscreen on Linux and record scoped renderer and state evidence.
---

Verify KineSync's Linux renderer and bounded JS state behavior before claiming a fix. Read AGENTS.md and docs/REPO_MAP.md first. This is not the mobile app and is never proof of iOS or Android performance.

Doctor. Run from the repository root.

```sh
python3 scripts/verification/verify-kinesync.py doctor
git status --short
git rev-parse HEAD
```

Stop if available disk falls below 3GB. Doctor checks tools, dependencies, ICD presence and whether an explicit Vulkan ICD path exists. It does not establish a working Vulkan adapter. The first capture does that. Use existing ExpoLyrics/node_modules, never install or mutate shared dependencies silently. A private worktree may symlink existing dependencies without running a package manager.

Launch. This is a short-lived offscreen executable, not a server. The drive stage rebuilds this checkout into the supplied private target before any capture, records that command and hashes every tracked repository file, including path-patched vendor sources and regression helpers, plus draft helper inputs and the binary, so a stale supplied executable cannot stand in for a fresh build. No login, phone, network provider or Metro is required. Use an isolated target directory and keep evidence outside it. On rescue use the installed explicit toolchain. Set CARGO_TARGET_DIR to an approved private build directory with sufficient capacity before this command.

```sh
CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo +1.97.0 build --offline --locked --manifest-path native/lyrics-renderer/Cargo.toml --example parity-capture -j 1
```

Do not share a writable Cargo target with another task. Do not write into live-tuning-dec5 or metro-development. Never start a second driver on a shared phone or logged-in app. When the normal disk is nearly full, report the capacity blocker rather than deleting other work. A task-owned executable tmpfs can be used with host permission, but its setup is host scaffolding, not an app requirement.

Drive. OUT is a new absolute evidence directory. BINARY is the absolute path to this checkout's just-built target/debug/examples/parity-capture. Run the actual Python helper with those arguments, not these shell variable names left unset.

```sh
python3 scripts/verification/verify-kinesync.py drive --out "$OUT" --binary "$BINARY"
```

The helper parses recorded seesaw and background-vocal TTML with the actual mobile parser, then calls prepareRustTrack with explicit style settings and verification-only credit metadata. Landscape uses LANDSCAPE_FONT_SCALE from the actual player-layout module, not a copied constant. The capture width and height are the Rust lyrics surface size, not an emulated full phone screen. It captures AMLL and Spicy in portrait and landscape at a vocal timestamp and after the final lyric. Both captures repeat and compare raw RGBA hashes. The helper selects the installed llvmpipe ICD when available and sets LP_NUM_THREADS=1 unless explicitly overridden. An initial multithreaded software Vulkan trial differed by one alpha unit in up to 15 pixels, so ordinary parallel driver output is not claimed byte-deterministic. Determinism means same host, fonts, adapter and code, not portable byte equality across GPUs. The renderer uses bundled validated SF Pro assets plus Linux fallback fonts. Missing glyphs fail, but Linux fallback is not identical to iOS. Never publish bundled fonts or licensed lyric captures through a public endpoint.

Evidence. Read evidence.json, not just the process exit status. It includes commit, dirty state, exact commands, expected and observed values, PNG paths, binary hash, packet hashes and PASS or FAIL per scoped check. Inspect the PNGs for visual claims. Repeat equality and nonempty pixels only prove reproducibility and renderability, not approved visual parity. Credits use the production footer overlay and blur exclusion path, not lyric-colored emission. Every capture also saves a .png.overlay.png of the isolated production footer overlay. The credits counterfactual must remove those actual overlay pixels, not merely change the whole image through a changed scroll target. Credit names in the corpus are clearly marked verification metadata, not provider claims.

The JS checks execute production detector, service and caller logic with injected external transport, clock, storage and native boundaries. They are bounded state-machine tests, not an authenticated Spotify session or an app UI journey. Never describe their injected provider responses as live provider validation. New checks must assert published playback, selected lyric payload or external effects, not source strings, call counts alone or expectations generated from the same implementation.

Capture is a deterministic seek with up to one second of 60Hz preroll, not a complete track-lifetime recording. Empty states, content replacement crossfade and user gesture replay are not currently driven by this helper. Evidence must keep those limits visible.

Cleanup. Each capture process exits and owns no server. The helper keeps only the evidence and fixture packets in OUT. Remove only a scratch target or dependency symlink that this run created, after all commands finish. For an approved task-owned tmpfs, unmount its exact path before removing the empty mountpoint. Never delete evidence. Confirm evidence.json and at least one PNG still exist after teardown.

A phone is still required for native bridge glue, touch ownership, Metal or mobile Vulkan behavior, album smoothness, actual rotation and GPU performance. Linux software Vulkan timings are not phone FPS. Do not run IPA builds, CI, publishing, pushes, rebases or tag operations without approval. Consult features/README.md for the maintained feature map and update the map whenever a new real journey is added. Re-run this skill after changing its instructions.

The tested recent-fix trial is lrc.red TTML arrival ownership from 1fd4afe9 and its mobile generator preservation in 64f31627. The drive executes scripts/verification/trial-recent-fix.cjs before and after. The before command loads the actual service source at 4b1debd5 through the existing asynchronous provider/parser/store journey and is expected to fail with a missing arrival owner. The after command executes the current service and must pass. No current checkout source is overwritten. A failing historical command is evidence of reproduction, not a failing current check. Preserve the actual assertion output so an unrelated historical crash is not mistaken for reproduction.
