# Loom Android benchmark

This experiment builds two debug APKs with genuine Android Rust lyric views and
runs them on one GitHub-hosted Ubuntu 24.04 emulator with KVM. The Rust dependency
is compiled in release mode for x86_64 and linked into each APK's JNI library. The
APKs use their own development Metro server and isolated 100-line renderer lab.
They are development clients and need the matching checkout to supply JS.

## Trigger and baseline

The workflows are manual-only. The Android whole-release comparison pins the
actual `v1.3.0` baseline `d932f8c4d093d3c19724292bc6312325d6b51d08` and Loom
candidate `e6ee17e3c644be47fd6c00d293356806bf2e98f8`. Source identities, ordered
parents, dependency bytes, GPU postimages and generated probe postimages are
checked independently of the coordinated harness revision. APK and Metro
checkouts are separate from the harness checkout.

Loom uses strict peer resolution. The RC baseline uses its own recorded npm
peer policy and the exact lockfile with `npm ci --ignore-scripts`. Async
Storage 2.2.0 and Reanimated 4.7.0 exclude the baseline's RN prerelease, so
strict peer resolution cannot install that unmodified checkout. Both sides
record the effective npm policy alongside the source and APK hashes. The
runner resolves the base platform package from its SDK catalog and checks the
Gradle boot classpath against that installed platform's `android.jar`.

The Loom archive is from upstream commit `355e53b9e36129fbee6d6bc1257156755965c720` and
npm verifies its integrity. Skia's published x86_64 static binary is verified
after install and needs no lifecycle scripts. The baseline uses RN
`0.88.0-rc.4`, Expo `58.0.7`, and React `19.3.0`. Loom uses RN `0.88.1`,
Expo `58.0.26`, and React `19.3.0`. Results compare the complete stacks.
The two lockfile provenance entries were refreshed. The development merge also
changed two importer files. Their output on both golden fixture rows matched
the previous importer exactly before their source hashes were refreshed.

## Workload and evidence

The benchmark alternates baseline, Loom, baseline, Loom, baseline, Loom using
one boot of an API 35 Google APIs x86_64 emulator at 1080 × 1920 and 420 dpi,
with software graphics requested through SwiftShader. The artifacts include
the running emulator's Vulkan adapter inventory. KVM accelerates the guest
CPU. The Rust runtime gates establish whether the app renders through Vulkan.
Each trial primes its isolated Metro,
force-stops the app and records `am start -W` for a cold Android process launch.
The activity timing includes the dev-client launch path with a warm bundler.

Every trial opens the 100-line Spicy lab, performs two swipes, updates the
position through a deep link, remounts the fixture through a distinct run
parameter and rotates to landscape. Changing position is a direct seek anchor
update. Changing the run parameter is a fixture remount. Neither implies
Spotify playback controls or a provider track transition.

A temporary generated copy of the Kotlin view logs the runtime track length,
native ready event, accepted anchors, first successful Rust present call and
successful present samples at most once per second. Native metrics are retained
only as raw diagnostics. The APK check requires the x86_64 Rust JNI library and those
logging statements in the packaged DEX. The trial requires a 100-line track,
a native ready event and two positive, time-advancing samples with increasing
successful present-call counts from the same view, generation and accepted
anchor sequence. The samples must follow a
successful present call for that anchor. Each swipe direction must reach
native scrolling. A fixture remount must prove a new view identity.
The summarizer replays these gates from raw logcat. Portrait and landscape
screenshots must also contain light pixels in the lyric viewport. This
rejects blank samples and keeps screenshots available for visual inspection.

The frozen baseline declares and requires `dev-render-metrics` for its Debug
JNI archive. The current candidate does not declare that feature. A generated
copy of the authenticated harness Rust builder enables it only for the baseline,
without editing either app source. Both retain the release Cargo profile and
locked dependency resolution. Receipts bind the Cargo manifest and selected
features. This instrumentation asymmetry is reported explicitly. Optional native
counters are neither compared nor replaced with invented zeros. Both sides use
the same successful-present proof and external FrameTimeline/HWUI measurements.

The artifacts retain APKs and build logs, adb activity timings, screenshots,
logcat, native events, meminfo, HWUI gfxinfo framestats and SurfaceFlinger
FrameTimeline traces. The summary uses HWUI completion latency and app
FrameTimeline tokens and durations as separate measurements. Native Rust
present calls establish that the lyric surface rendered, while FrameTimeline
observes application surface presentation and can include other app content.
JS timer delay is excluded. The Android development builds, emulator and
small sample are suitable for an exploratory comparison. Native build and
runtime compatibility require a completed CI run.

Missing native proof, invalid screenshots, missing app FrameTimeline frames
and incomplete trial sequences fail the benchmark. Failed runs still upload
available raw artifacts. Each summary metric gives both medians and the median
of the three paired Loom-minus-baseline differences.

## iOS artifact

`loom-release-ipa.yml` uses the standard Xcode 27 runner. It installs the
locked dependencies, builds the Rust device XCFramework in release mode,
prebuilds the full app with Loom's source plugin and excludes the development
client pods in the generated Podfile. Xcode builds Release for arm64 iPhoneOS
with signing disabled. The workflow verifies the Rust symbol and checks that
the IPA contains the same nonempty Hermes `main.jsbundle` produced by Xcode.
The IPA and validation logs are Actions artifacts. The build does not launch a
Metro server or publish a release.

## Local harness checks

```sh
bash -n scripts/loom-benchmark/build.sh
bash -n scripts/loom-benchmark/build-ios.sh
PYTHONDONTWRITEBYTECODE=1 python3 scripts/loom-benchmark/summarize.py --self-test
actionlint .github/workflows/loom-benchmark.yml .github/workflows/loom-release-ipa.yml
```
