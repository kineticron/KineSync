#!/usr/bin/env python3
"""Isolated Linux verification with persistent, scoped machine evidence."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def command(args, cwd=ROOT, env=None):
    try:
        result = subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True, timeout=180)
    except subprocess.TimeoutExpired as exc:
        def text(value):
            return value.decode(errors="replace") if isinstance(value, bytes) else value or ""
        result = subprocess.CompletedProcess(args, 124, text(exc.stdout), text(exc.stderr) + "\nTimed out after 180 seconds")
    return result, {"command": args, "cwd": str(cwd), "exit_code": result.returncode,
                    "stdout": result.stdout, "stderr": result.stderr}


def doctor():
    free = shutil.disk_usage(ROOT).free
    checks = {"disk_free_bytes": free, "minimum_free_bytes": 3_000_000_000,
              "cargo": shutil.which("cargo"), "node": shutil.which("node"),
              "app_dependencies": (ROOT / "ExpoLyrics/node_modules/esbuild").exists(),
              "vulkan_override_valid": all(Path(p).exists() for p in os.environ.get("VK_ICD_FILENAMES", "").split(":") if p),
              "vulkan_icds": sorted(str(p) for p in Path("/usr/share/vulkan/icd.d").glob("*.json"))}
    checks["status"] = "PASS" if free >= checks["minimum_free_bytes"] and all(
        checks[k] for k in ("cargo", "node", "app_dependencies", "vulkan_icds", "vulkan_override_valid")) else "FAIL"
    return checks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["doctor", "drive"])
    parser.add_argument("--out", type=Path)
    parser.add_argument("--binary", type=Path)
    opts = parser.parse_args()
    # Pin software Vulkan for repeatability when available, without modifying production rendering.
    lvp = next(iter(sorted(Path("/usr/share/vulkan/icd.d").glob("lvp_icd*.json"))), None)
    if lvp:
        os.environ.setdefault("VK_ICD_FILENAMES", str(lvp))
        os.environ.setdefault("LP_NUM_THREADS", "1")
    os.environ.setdefault("XDG_RUNTIME_DIR", "/tmp")
    health = doctor()
    if opts.mode == "doctor":
        print(json.dumps(health, indent=2))
        return int(health["status"] != "PASS")
    if not opts.out or not opts.binary:
        parser.error("drive requires --out and --binary")
    out = opts.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if (out / "evidence.json").exists():
        parser.error("Choose a new evidence directory, existing evidence will not be overwritten")
    evidence = {"commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                "dirty": subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True),
                "doctor": health, "checks": [],
                "vulkan_icd": os.environ.get("VK_ICD_FILENAMES"),
                "llvmpipe_threads": os.environ.get("LP_NUM_THREADS"),
                "limits": {"native_glue": "NOT_RUN", "device_gpu_performance": "NOT_RUN",
                           "interactive_rotation": "NOT_RUN", "full_app": "NOT_RUN",
                           "provider_network": "NOT_RUN", "content_crossfade": "NOT_RUN"}}
    evidence_file = out / "evidence.json"

    def save():
        evidence_file.write_text(json.dumps(evidence, indent=2))

    def run_check(name, args, cwd=ROOT, expected_exit=0):
        if shutil.disk_usage(ROOT).free < 3_000_000_000:
            raise RuntimeError("Disk below 3GB, stopping without deleting other work")
        result, record = command(args, cwd)
        record.update(name=name, expected="exit " + str(expected_exit), observed=result.returncode,
                      status="PASS" if result.returncode == expected_exit else "FAIL")
        evidence["checks"].append(record)
        save()
        return result

    # Cargo path patches and regression helper imports are not bound by lockfiles.
    # Content-bind every tracked repository input, then add our untracked draft helpers.
    tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    sources = [ROOT / path for path in tracked if path]
    sources += list((ROOT / "native/lyrics-renderer/src").rglob("*.rs"))
    sources += list((ROOT / "scripts/verification").glob("*.*"))
    sources += [ROOT / p for p in (
        "native/lyrics-renderer/Cargo.toml", "native/lyrics-renderer/Cargo.lock",
        "native/lyrics-renderer/examples/parity-capture.rs",
        "ExpoLyrics/lib/rust-lyrics-preparation.ts", "ExpoLyrics/lib/rust-lyrics-protocol.js",
        "ExpoLyrics/lib/lyrics-ttml-import.js", "ExpoLyrics/constants/player-layout.ts",
        "ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf", "ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf",
        "DesktopBridge/test/fixtures/crush-seesaw.ttml", "DesktopBridge/test/fixtures/lrc-red/KRA381702796.ttml")]
    evidence["source_sha256"] = {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
                                 for p in sorted(set(sources)) if p.is_file()}
    save()
    if health["status"] != "PASS":
        return 1
    try:
        binary_path = opts.binary.resolve()
        target = binary_path.parents[2]
        if not target.is_relative_to(ROOT) or binary_path.relative_to(target).as_posix() != "debug/examples/parity-capture":
            raise RuntimeError("Binary must be this private worktree's target/debug/examples/parity-capture")
        os.environ.update(CARGO_TARGET_DIR=str(target), CARGO_PROFILE_DEV_DEBUG="0", CARGO_INCREMENTAL="0")
        evidence["build_environment"] = {k: os.environ[k] for k in (
            "CARGO_TARGET_DIR", "CARGO_PROFILE_DEV_DEBUG", "CARGO_INCREMENTAL")}
        evidence["binary_path"] = str(binary_path)
        build = run_check("build this checkout before driving",
                          ["cargo", "+1.97.0", "build", "--offline", "--locked", "--manifest-path",
                           "native/lyrics-renderer/Cargo.toml", "--example", "parity-capture", "-j1"])
        if build.returncode:
            return 1
        run_check("exact Rust toolchain", ["rustc", "+1.97.0", "--version"])
        prepared = run_check("recorded TTML through production mobile preparation",
                             ["node", "scripts/verification/prepare-fixtures.cjs", str(out / "fixtures")])
        if prepared.returncode:
            return 1
        binary = str(opts.binary.resolve())
        evidence["binary_sha256"] = hashlib.sha256(Path(binary).read_bytes()).hexdigest()
        for fixture in json.loads((out / "fixtures/manifest.json").read_text()):
            width, height = (844, 390) if fixture["landscape"] else (390, 844)
            for time in fixture["times"]:
                name = Path(fixture["file"]).stem + "-" + str(time)
                digests = []
                for attempt in range(2):
                    png = out / (name + ("-repeat" if attempt else "") + ".png")
                    result = run_check(name + "-capture-" + str(attempt),
                        [binary, fixture["file"], str(width), str(height), "1", str(time), str(png)])
                    if result.returncode:
                        continue
                    observation = json.loads(result.stdout.strip().splitlines()[-1])
                    evidence["checks"][-1]["render"] = observation
                    evidence["checks"][-1]["png"] = str(png)
                    digests.append(observation["rgba_sha256"])
                    save()
                evidence["checks"].append({"name": name + "-determinism", "expected": "two identical RGBA hashes",
                    "observed": digests, "status": "PASS" if len(digests) == 2 and digests[0] == digests[1] else "FAIL"})
                save()
        fixtures = json.loads((out / "fixtures/manifest.json").read_text())
        baseline = fixtures[0]
        original = json.loads(Path(baseline["file"]).read_text())
        for label, mutate, time in [
                ("credits affect production footer pixels", lambda p: p.pop("credits", None), baseline["times"][-1]),
                ("settings affect production layout pixels", lambda p: p["settings"].update(font_scale=1.6), baseline["times"][0])]:
            changed = json.loads(json.dumps(original))
            mutate(changed)
            stem = "without-credits" if label.startswith("credits") else "large-font"
            packet = out / (stem + ".json")
            packet.write_text(json.dumps(changed))
            png = out / (stem + ".png")
            result = run_check(label, [binary, str(packet), "390", "844", "1", str(time), str(png)])
            if result.returncode == 0:
                observation = json.loads(result.stdout.strip().splitlines()[-1])
                base_name = Path(baseline["file"]).stem + "-" + str(time) + "-capture-0"
                base = next(c["render"]["rgba_sha256"] for c in evidence["checks"] if c["name"] == base_name)
                evidence["checks"][-1].update(
                    expected="different pixel hash when only " + stem + " changes",
                    observed={"baseline": base, "changed": observation["rgba_sha256"]},
                    status="PASS" if (base != observation["rgba_sha256"] and (
                        not label.startswith("credits") or (observation["overlay"]["nontransparent_pixels"] == 0 and
                        next(c["render"]["overlay"]["nontransparent_pixels"] for c in evidence["checks"] if c["name"] == base_name) > 0))) else "FAIL",
                    render=observation, png=str(png))
                save()
        before = run_check("recent TTML fix historical reproduction, missing arrival owner expected",
                  ["node", "scripts/verification/trial-recent-fix.cjs", "before"], expected_exit=1)
        if "assert.ok(parentB)" not in before.stderr or "actual: undefined" not in before.stderr:
            evidence["checks"][-1]["status"] = "FAIL"
            evidence["checks"][-1]["expected"] = "historical missing parentB arrival handle assertion, not any exit 1"
            save()
        run_check("recent TTML fix current parser and store preserve arrival owner",
                  ["node", "scripts/verification/trial-recent-fix.cjs", "after"])
        for name, script in [
            ("Spotify reconnect production state machine with injected transport and clock",
             "check-spotify-recovery.mjs"),
            ("source selection real service and callers with provider IO boundaries",
             "check-mobile-picker-cache.cjs"),
            ("recent replacement-follow regression", "check-fast-lyric-loading.cjs"),
        ]:
            run_check(name, ["node", "scripts/" + script], ROOT / "ExpoLyrics")
    except Exception as error:
        evidence["checks"].append({"name": "harness", "expected": "completed drive",
                                   "observed": str(error), "status": "FAIL"})
    finally:
        evidence["status"] = "PASS" if evidence["checks"] and all(
            c["status"] == "PASS" for c in evidence["checks"]) else "FAIL"
        save()
    print(evidence_file)
    return int(evidence["status"] != "PASS")


if __name__ == "__main__":
    sys.exit(main())
