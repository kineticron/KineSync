# Package tests

Use the repository's Node version and existing ExpoLyrics and DesktopBridge dependencies.

```sh
node scripts/run-tests.cjs
npm --prefix ExpoLyrics test
npm --prefix DesktopBridge test
node scripts/run-tests.cjs --jobs=1 --json
```

The root command runs the default test checks of both packages. Each package's
`npm test` selects its own checks. The manifest lists the ExpoLyrics leaf
commands explicitly and selects DesktopBridge's top-level `test/*.test.js`
files for Node's test runner. Existing named scripts remain available for
focused runs such as `npm --prefix ExpoLyrics run test:spotify-detector`.
Update the manifest alongside changes to scripts covered by the package defaults.

Each command runs in its package directory with the caller's environment.
The runner uses up to three workers by default. Set `--jobs=N` to change the
limit and `--timeout-ms=N` to change the 60-second per-command timeout. Identical
commands in the same directory with the same environment overrides run once.
The scanner onboarding check and all four detector mode and platform combinations
run separately. The checks that orchestrate other checks internally still own
those calls.

The runner continues after failures and reports results in manifest order.
Any failing or timed-out command makes the invocation exit nonzero. Counts
represent check commands, with one command per DesktopBridge test file.
`--json` emits the same results with per-command timing and total wall time.
Every invocation executes its checks from scratch. There is no result or setup
cache.

## Optional diagnostics

The following commands are opt-in and run from `ExpoLyrics/`. Supply the
prerequisites before running them.

| Diagnostic | Command and prerequisites |
| --- | --- |
| Shaping and paint baseline | `node scripts/check-native-shaping-paint.cjs --baseline FILE` or `--glyph-baseline FILE` with the matching pinned source file. |
| Shirorekha pixel probe | `node scripts/check-native-shirorekha.cjs --font DEVANAGARI.ttf --rtl-font ARABIC.ttf --out DIR` with CanvasKit, real fonts, and the pinned ownership source in local Git history or supplied via `--ownership-baseline FILE`. |
| Native lyrics profiling | `npm run profile:lyrics-native -- SERIAL` with ADB and an installed development app with the renderer lab. |
| Android capture | `npm run profile:android -- SERIAL SECONDS LABEL` with ADB and an installed release app running on the target. |
| Emulator benchmark | `npm run benchmark:emulator -- SERIAL` with ADB and a running app exposing its benchmark WebView for debugging. |

The optional host credits diagnostic runs from the repository root with
`node native/lyrics-renderer/test/credits-switch-host.cjs` and requires an
active compatible Rust toolchain. Native device tests require a compatible
development build and device. The broader inventory also includes repository
checks, additional mobile regressions, Cargo tests, and website and CI checks.
These have separate entrypoints and prerequisites.
