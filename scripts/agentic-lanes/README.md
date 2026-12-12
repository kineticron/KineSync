# Local verification lanes

Use Python 3.11+ from the repository root and trusted local inputs. Run one lane at a time. Use absolute file paths and a **new** private output directory under an existing parent. Each run writes artifacts once and finishes with `evidence.json`. Exit codes are 0 for PASS, 1 for FAIL and 2 for BLOCKED. Later steps stay NOT_RUN. Invalid arguments and unavailable output paths return JSON on stderr. Keep logs, screenshots, fonts and packets private.

## Dedicated BlueStacks on Windows

Have the provisioner independently supply a private allowlist for a dedicated test instance. Example format with placeholder values follows.

```json
{"dedicated":true,"instance":"Nougat64_9","serial":"127.0.0.1:5595","android_id":"0123456789abcdef"}
```

The JSON object requires `dedicated` as the literal boolean true, `instance` as the exact host instance name (1 to 64 ASCII letters, digits or underscores), `serial` as an explicit `127.0.0.1:PORT` with port 1024 through 65535, and `android_id` as 16 lowercase hexadecimal digits. Duplicate JSON keys, all-zero IDs and the generic `9774d56d682e549c` ID are rejected. The provisioner supplies the dedicated assertion, not the trial.

Provision a new disposable guest through the installed BlueStacks Multi-instance Manager while the Windows desktop is unlocked. There is no verified CLI instance-creation command. Do not reuse, rename, clone or modify the existing Nougat32 or Tiramisu64 guests, or any existing AVD. If no dedicated guest is provisioned, stop here. Give the guest its own ADB endpoint and independently record its shell user's secure Android ID during provisioning. Store the allowlist privately outside this checkout.

Supply `--host-config` with the actual `$env:ProgramData\BlueStacks_nxt\bluestacks.conf`. The script reads that file only and rejects copied configs at other paths. It requires exactly one quoted decimal `bst.instance.NAME.adb_port="PORT"` and `bst.instance.NAME.status.adb_port="PORT"` mapping for every host instance present in the config, including both protected guests. Both fields for the selected guest must match the serial port. Missing, malformed, duplicate or conflicting mappings block before any player, aapt or ADB process. A selected port used by any other guest also blocks. Nougat32 and Tiramisu64 are always forbidden, case-insensitively, even with a matching allowlist. Known RA-WINDOWS endpoints 5555 and 5556 remain forbidden even if host mappings change. Do not edit host config or existing guests to bypass a blocked preflight. A newly provisioned guest with inconsistent configured and active ports needs provisioner investigation.

Use the shell user’s secure Android ID as the token. Never learn it from the endpoint during a trial. Clones sharing a token are unsuitable. Use the local default ADB server. Supply trusted executables and an APK approved for this guest. This starts the player, connects, installs with replacement and launches the app. It leaves the guest running.

```powershell
python -B scripts/agentic-lanes/android.py --player "$env:ProgramFiles\BlueStacks_nxt\HD-Player.exe" --adb "$env:ProgramFiles\BlueStacks_nxt\HD-Adb.exe" --serial 127.0.0.1:5595 --instance Nougat64_9 --allowlist C:\lab\guest.json --host-config "$env:ProgramData\BlueStacks_nxt\bluestacks.conf" --apk C:\lab\app.apk --aapt C:\lab\aapt.exe --out C:\lab\android-01
```

Without aapt, explicitly attest the artifact with `--package dev.kineticron.KineSync`. The installed base APK must match the input SHA-256. Unknown GLES or missing, ambiguous or software Vulkan blocks installation. Guest declarations cannot prove the app’s actual GPU. Three one-second-spaced captures use display dimensions. Failures retain partial evidence and attempt diagnostics only with a verified app session. Logcat starts at the guest launch second. Frame data covers new completed unflagged HWUI vsyncs between snapshots, with the latest completion per vsync. It cannot establish visible FPS.

## Native RTX 3060 on Windows

Build both examples together from the reviewed checkout with a private target directory. Use the resulting release examples directory and a production-prepared track packet with explicit settings and appearance metadata.

```powershell
cargo build --locked --offline --release --manifest-path native/lyrics-renderer/Cargo.toml --target-dir C:\lab\target --example agentic-bench --example parity-capture
python -B scripts/agentic-lanes/rtx.py --examples C:\lab\target\release\examples --packet C:\lab\track.json --width 1080 --height 1920 --dpr 3 --time-ms 3000 --out C:\lab\rtx-01
```

The benchmark gates the actual Vulkan adapter, warms up 10 times and records 100 fixed prepared lyric renders with blur. Wall time includes CPU encoding, queue completion and profiling readback. PNG work, layout, live motion and footer composition are outside that measurement. `timings.json` preserves raw samples and nearest-rank percentiles. The separate production replay includes appearance, preroll and credits. Its reported adapter must match. Binary hashes identify supplied tools. Source provenance depends on the operator’s build.

Without an approved reference the comparison is BLOCKED. Add `--golden C:\lab\approved.png --approval C:\lab\review.json` for an independently reviewed deterministic reference. The JSON must contain `approved` set to true, `png_sha256` with the reviewed file digest and `environment` equal to the approved reference’s full `environment.json` object. Protect both inputs outside run directories. The tool never approves a capture. Exact PNG bytes establish a scoped regression check only. Visual parity and mobile performance require separate review.

## Simbox inventory

Linux x86sim is a Linux route independent of the macOS KVM route. WSL is unverified and blocked. Run `python3 -B scripts/agentic-lanes/simbox.py --out /absolute/new-run`. Only with lawful official Apple inputs add `--official-assets --xcode /path/Xcode.xip --runtime /path/runtime.dmg`. The operator attests origin and rights. The doctor inventories files, Python 3.12+, tools and GPU access. It never installs, downloads, extracts or boots anything. Simulator execution stays NOT_RUN.

Run local tests with `python3 -B scripts/test/agentic-lanes_test.py -v`. Tests use fake external commands. They retain small fixtures under the explicit parent `/home/kit/files/agentic-lanes-test-fixtures`, never the checkout. Set `AGENTIC_LANES_TEST_ROOT` to an absolute private parent outside every Git worktree on other hosts. Tests create that parent if absent and never delete fixtures.

## Recorded hardware status

The original eight files passed native Windows release compilation for `agentic-bench` and `parity-capture` with `--locked --offline`. A separate production replay capture reported an NVIDIA GeForce RTX 3060 discrete Vulkan adapter. That does not establish a completed run of this benchmark lane. The scheduled benchmark's output and exit status were not recovered, so there are no verified benchmark samples or approved golden comparison.

The Android lane has only mocked command-boundary tests. No dedicated guest has been verified or exercised by this lane, and no APK install or Android capture is claimed. Read-only RA-WINDOWS inventory found Nougat32 configured/active port 5555 and Tiramisu64 configured port 5555, active port 5556. Existing guests and AVDs were not changed. Simulator execution remains NOT_RUN.
