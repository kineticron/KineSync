#!/usr/bin/env python3
"""Drive both instrumented development APKs on one already-running emulator."""

import argparse
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import signal
import struct
import subprocess
import time
from decimal import Decimal
from uuid import uuid4
from urllib.parse import quote, urlencode
from urllib.request import urlopen

APP = "dev.kineticron.KineSync"
ACTIVITY = f"{APP}/.MainActivity"
PORT = 8081
ORDER = ("baseline", "loom") * 3


def command(args, *, timeout=30, **kwargs):
    return subprocess.run(args, check=True, timeout=timeout, **kwargs)


def adb(*args, **kwargs):
    return command(["adb", *args], **kwargs)


def emulator(*args, **kwargs):
    for name in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        root = os.environ.get(name)
        if root:
            binary = Path(root).expanduser().resolve() / "emulator" / "emulator"
            if binary.is_file() and os.access(binary, os.X_OK):
                return command([str(binary), *args], **kwargs)
    raise FileNotFoundError("No executable SDK emulator under ANDROID_HOME or ANDROID_SDK_ROOT")


def shell(*args, **kwargs):
    return adb("shell", shlex.join(args), **kwargs)


def capture(path, fn, *args, **kwargs):
    with path.open("wb") as stream:
        fn(*args, stdout=stream, stderr=subprocess.STDOUT, **kwargs)


def text_shell(*args):
    return shell(*args, capture_output=True, text=True).stdout


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def poll(check, description, seconds=75):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        result = check()
        if result is not None:
            return result
        time.sleep(0.5)
    raise RuntimeError(f"Timed out waiting for {description}")


def events(log):
    rows = []
    for line in log.splitlines():
        match = re.search(r"KineSyncBench\s*:\s*(state=.+)$", line)
        if match:
            rows.append(dict(re.findall(r"(\w+)=([^\s]+)", match[1])))
    return rows


def proof(rows, *, after=0, exclude_view=None, required_view=None, position=None,
          landscape=False, samples_after=None):
    """Prove the current view presented and advanced after the qualifying event."""
    identity = None
    track = ready = anchor = presented = None
    samples = []
    for index, row in enumerate(rows):
        key = row.get("view"), row.get("generation")
        if None in key:
            continue
        state = row["state"]
        if state == "track":
            identity, track = key, row
            ready = anchor = presented = None
            samples = []
        elif key == identity:
            if state in ("waiting", "surfaceDestroyed", "error"):
                presented, samples = None, []
                if state != "waiting":
                    ready = None
                if state == "error":
                    anchor = None
            elif state == "ready":
                ready = row
            elif state == "anchor":
                presented, samples = None, []
                anchor = row if (landscape or index >= after) and (
                    position is None or abs(float(row["position"]) - position) < 2000
                ) else None
            elif anchor and ready and row.get("sequence") == anchor.get("sequence"):
                if state == "presented" and index >= after:
                    presented, samples = row, []
                elif state == "metrics" and presented and index >= (samples_after or after):
                    frames, sampled, width, height, calls = (
                        float(row[field]) for field in ("frames", "sampleNativeMs", "width", "height", "presentCalls")
                    )
                    if (not all(math.isfinite(value) and value > 0 for value in (frames, sampled, width, height, calls))
                            or sampled <= max(float(anchor["nativeMs"]), float(presented["nativeMs"]))
                            or (landscape and width <= height)):
                        samples = []
                        continue
                    if samples and any(float(row[field]) <= float(samples[-1][field])
                                       for field in ("frames", "sampleNativeMs", "presentCalls")):
                        samples = []
                    samples.append(row)

    if (track and int(track["lines"]) == 100 and len(samples) >= 2 and identity[0] != exclude_view
            and (required_view is None or identity[0] == required_view)):
        return {"view": identity[0], "generation": identity[1], "track": track, "ready": ready,
                "anchor": anchor, "presented": presented, "samples": samples}
    return None


def native_events():
    return events(adb("logcat", "-d", "-s", "KineSyncBench:I", text=True, capture_output=True).stdout)


def lab_url(run, position):
    query = urlencode({"renderer": "spicy", "lines": 100, "position": position, "run": run})
    return f"expolyrics://renderer-lab?{query}"


def launch(url, output):
    capture(output, shell, "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", url, "-n", ACTIVITY, timeout=95)
    receipt = output.read_text()
    if "Status: ok" not in receipt or re.search(r"(?im)^Error:", receipt):
        raise RuntimeError(f"Android could not start the requested activity. See {output}")


def screenshot(path, landscape=False):
    with path.open("wb") as stream:
        adb("exec-out", "screencap", "-p", stdout=stream)
    return check_screenshot(path, landscape)


def check_screenshot(path, landscape=False):
    from PIL import Image

    with path.open("rb") as stream:
        header = stream.read(24)
    if len(header) != 24 or not header.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError(f"Invalid emulator screenshot {path}")
    width, height = struct.unpack(">II", header[16:24])
    if (landscape and width <= height) or (not landscape and width >= height):
        raise RuntimeError(f"Unexpected screenshot orientation {width}x{height} in {path}")
    with Image.open(path) as image:
        content = image.convert("RGB").crop((width // 10, height // 4, width * 9 // 10, height * 4 // 5))
        width_used, height_used = content.size
        ink = sum(1 for red, green, blue in content.getdata()
                  if min(red, green, blue) >= 160 and max(red, green, blue) - min(red, green, blue) < 65)
    if ink < 150:
        raise RuntimeError(f"No light lyric content in the renderer region of {path}")
    return {"width": width, "height": height, "sampled_pixels": width_used * height_used, "light_pixels": ink}


@contextlib.contextmanager
def metro(source, variant, path):
    env = {
        **os.environ,
        "CI": "1",
        "EXPO_OFFLINE": "1",
        "EXPO_NO_TELEMETRY": "1",
        "KINESYNC_ISOLATED_LYRICS_LAB": "1",
        "KINESYNC_RENDERER": "loom" if variant == "loom" else "fabric",
        "KINESYNC_PRIVATE_ROOT": str(source),
        "NODE_OPTIONS": "--require=" + str(Path(__file__).resolve().parent / "retain-node-cleanup.cjs"),
        "HOME": str(source / ".benchmark-private/home"),
        "TMPDIR": str(source / ".benchmark-private/tmp"),
        "TMP": str(source / ".benchmark-private/tmp"),
        "TEMP": str(source / ".benchmark-private/tmp"),
        "npm_config_cache": str(source / ".benchmark-private/npm-cache"),
    }
    with path.open("wb") as log, subprocess.Popen(
        ["node", "node_modules/expo/bin/cli", "start", "--dev-client", "--localhost", "--port", str(PORT)],
        cwd=source / "ExpoLyrics", env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
    ) as process:
        def online():
            if process.poll() is not None:
                raise RuntimeError(f"Metro stopped. See {path}")
            try:
                with urlopen(f"http://127.0.0.1:{PORT}/status", timeout=2) as response:
                    return True if b"packager-status:running" in response.read() else None
            except OSError:
                return None

        try:
            poll(online, "Metro to become available")
            yield
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


def device_boottime_ns():
    return int(Decimal(text_shell("cat", "/proc/uptime").split()[0]) * 1_000_000_000)


@contextlib.contextmanager
def frame_trace(directory):
    config = directory / "frametimeline.pbtxt"
    config.write_text(
        'buffers { size_kb: 8192 fill_policy: RING_BUFFER }\n'
        'data_sources { config { name: "android.surfaceflinger.frametimeline" } }\n'
        'duration_ms: 55000\n'
    )
    target = f"/data/misc/perfetto-traces/kinesync-{directory.name}-{uuid4().hex}.perfetto-trace"
    receipt = {"remote_trace": target, "recorder_start_ns": device_boottime_ns()}
    with config.open("rb") as source, (directory / "perfetto.log").open("wb") as log, subprocess.Popen(
        ["adb", "shell", "-T", "perfetto", "--txt", "-c", "-", "-o", target],
        stdin=source, stdout=log, stderr=subprocess.STDOUT,
    ) as recorder:
        try:
            yield receipt
        finally:
            try:
                status = recorder.wait(timeout=65)
            except subprocess.TimeoutExpired:
                recorder.terminate()
                recorder.wait(timeout=10)
                raise
            receipt["recorder_exit"] = status
            receipt["recorder_end_ns"] = device_boottime_ns()
            write_json(directory / "trace-window.json", receipt)
            if status != 0:
                raise RuntimeError(f"Perfetto recorder failed with exit {status}")
            capture(directory / "perfetto-pull.log", adb, "pull", target, str(directory / "frametimeline.perfetto-trace"))
            if not (directory / "frametimeline.perfetto-trace").stat().st_size:
                raise RuntimeError("The finalized Perfetto trace is empty")


def run_trial(directory, source, apk, variant, index, *, proof_only=False):
    directory.mkdir()
    with apk.open("rb") as stream:
        apk_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    write_json(directory / "trial.json", {"variant": variant, "trial": index, "apk_sha256": apk_hash})
    shell("wm", "user-rotation", "lock", "0")
    time.sleep(1)
    subprocess.run(["adb", "uninstall", APP], capture_output=True, timeout=30)
    capture(directory / "install.txt", adb, "install", str(apk), timeout=90)
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    adb("logcat", "-c")
    with (directory / "logcat.txt").open("wb") as logcat, subprocess.Popen(
        ["adb", "logcat", "-v", "threadtime"], stdout=logcat, stderr=subprocess.STDOUT,
    ) as logger:
        try:
            with metro(source, variant, directory / "metro.log"):
                # Prime each Metro before measuring a cold Android process launch.
                dev_url = "expolyrics://expo-development-client/?url=" + quote(f"http://127.0.0.1:{PORT}", safe="")
                launch(dev_url, directory / "prime-start.txt")
                poll(lambda: proof(native_events()), "native proof during Metro warmup")
                shell("am", "force-stop", APP)
                process = subprocess.run(["adb", "shell", "pidof", APP], capture_output=True, timeout=10)
                if process.stdout.strip() or process.returncode != 1:
                    raise RuntimeError("App process is still running before the cold launch")
                adb("logcat", "-c")
                launch(dev_url, directory / "cold-start.txt")
                initial = poll(lambda: proof(native_events()), "native proof after cold launch")
                write_json(directory / "cold-proof.json", initial)
                boundaries = {"cold": 0, "initial": len(native_events())}

                run_id = f"measured-{index}"
                launch(lab_url(run_id, 6000), directory / "open-lab.txt")
                active = poll(lambda: proof(native_events(), after=boundaries["initial"], exclude_view=initial["view"], position=6000),
                              "the 100-line measurement view")
                write_json(directory / "portrait-evidence.json", screenshot(directory / "portrait.png"))
                if proof_only:
                    rows = native_events()
                    if any(row["state"] == "error" for row in rows):
                        raise RuntimeError("Native error during pair initialization gate")
                    fresh = proof(rows, after=boundaries["initial"], exclude_view=initial["view"], position=6000)
                    if not fresh:
                        raise RuntimeError("Presentation proof lost before pair gate completion")
                    write_json(directory / "init-presentation-proof.json", fresh)
                    shell("am", "force-stop", APP)
                    shell("wm", "user-rotation", "lock", "0")
                else:
                    capture(directory / "meminfo-before.txt", shell, "dumpsys", "meminfo", APP)
                    with frame_trace(directory) as window:
                        trace_start = time.monotonic()
                        shell("dumpsys", "gfxinfo", APP, "reset")
                        window["workload_start_ns"] = device_boottime_ns()
                        time.sleep(3)
                        shell("input", "swipe", "540", "1450", "540", "620", "420")
                        time.sleep(1)
                        shell("input", "swipe", "540", "620", "540", "1450", "420")
                        time.sleep(2)
                        scrolls = [row for row in native_events() if row["state"] == "scroll" and row["view"] == active["view"]
                                   and row["generation"] == active["generation"]]
                        write_json(directory / "scroll.json", scrolls)
                        if {row["direction"] for row in scrolls} != {"1", "-1"}:
                            raise RuntimeError("Both swipe directions must reach the native Rust scroll path")
                        boundaries["seek"] = len(native_events())
                        launch(lab_url(run_id, 38000), directory / "seek.txt")
                        seek = poll(lambda: proof(native_events(), after=boundaries["seek"], required_view=active["view"], position=38000),
                                    "a native seek anchor on the same fixture view", seconds=12)
                        time.sleep(3)
                        boundaries["fixture_remount"] = len(native_events())
                        launch(lab_url(f"remount-{index}", 81000), directory / "fixture-remount.txt")
                        remount = poll(lambda: proof(native_events(), after=boundaries["fixture_remount"], exclude_view=active["view"], position=81000),
                                       "native proof from the remounted fixture", seconds=12)
                        time.sleep(3)
                        boundaries["rotation"] = len(native_events())
                        shell("wm", "user-rotation", "lock", "1")
                        time.sleep(4)
                        write_json(directory / "landscape-evidence.json", screenshot(directory / "landscape.png", landscape=True))
                        boundaries["completion"] = len(native_events())
                        finished = poll(lambda: proof(native_events(), after=boundaries["rotation"],
                                                      samples_after=boundaries["completion"], landscape=True),
                                        "fresh presents on the current landscape view", seconds=12)
                        window["workload_end_ns"] = device_boottime_ns()
                        if time.monotonic() - trace_start >= 50:
                            raise RuntimeError("Workload exceeded its FrameTimeline capture window")
                        capture(directory / "gfxinfo.txt", shell, "dumpsys", "gfxinfo", APP, "framestats")
                        capture(directory / "surfaceflinger-layers.txt", shell, "dumpsys", "SurfaceFlinger", "--list")
                        capture(directory / "surfaceflinger.txt", shell, "dumpsys", "SurfaceFlinger")
                    capture(directory / "meminfo-after.txt", shell, "dumpsys", "meminfo", APP)
                    write_json(directory / "native-phase-boundaries.json", boundaries)
                    write_json(directory / "native-proof.json", {"initial": active, "seek": seek, "fixture_remount": remount, "completion": finished})
        except Exception:
            with (directory / "failure.png").open("wb") as stream:
                subprocess.run(["adb", "exec-out", "screencap", "-p"], stdout=stream, check=False, timeout=10)
            raise
        finally:
            logger.terminate()
            logger.wait(timeout=10)
            capture(directory / "logcat-final.txt", adb, "logcat", "-d", "-v", "threadtime")
            final_events = events((directory / "logcat-final.txt").read_text())
            write_json(directory / "native-events.json", final_events)
        if any(row["state"] == "error" for row in final_events):
            raise RuntimeError("Rust reported a native error during the measured trial")
        if proof_only:
            return
        if not proof(final_events, after=boundaries["rotation"],
                     samples_after=boundaries["completion"], landscape=True):
            raise RuntimeError("The current landscape view lost native proof before trial completion")


def validate_pair_inputs(output, paths, apk_dir):
    """Verify both variant source overlays and exact invocation H before device actions."""
    import importlib.util
    harness_root = Path(__file__).resolve().parents[2]
    helper_path = harness_root / "scripts/loom-benchmark/android-pair-policy.py"
    spec = importlib.util.spec_from_file_location("android_pair_provenance", helper_path)
    pair = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pair)
    expected_harness = os.environ.get("KINESYNC_EXPECTED_HARNESS_SHA", "")
    policy_bytes = (harness_root / "scripts/loom-benchmark/android-pair-policy.json").read_bytes()
    patch = (harness_root / "scripts/loom-benchmark/android-pair-policy.patch").read_bytes()
    child_bytes = (harness_root / "scripts/loom-benchmark/android-pair-child.json").read_bytes()
    policy = pair.provenance(harness_root, expected_harness, policy_bytes, patch, child_bytes)
    for path in (Path(__file__).resolve(), helper_path,
                 harness_root / "scripts/loom-benchmark/android-pair-policy.json",
                 harness_root / "scripts/loom-benchmark/android-pair-policy.patch",
                 harness_root / "scripts/loom-benchmark/android-pair-child.json"):
        if path.is_symlink() or path.read_bytes() != pair.git(
                harness_root, "show", expected_harness + ":" + str(path.relative_to(harness_root))):
            raise RuntimeError("executed gate dependency differs from committed H")
    for variant in ("baseline", "loom"):
        record = policy["variants"][variant]
        source = paths[variant]
        head = pair.git(source, "rev-parse", "HEAD").decode().strip()
        if head != record["source_sha"] or pair.parents(source, head) != record["parents"]:
            raise RuntimeError("immutable original source identity mismatch")
        actual_receipt = pair.strict_json((output / f"{variant}-metro/android-pair-policy.json").read_bytes())
        expected = pair.receipt(policy, policy_bytes, variant, expected_harness, helper_path.read_bytes())
        build = {}
        for line in (output / f"{variant}-build-info.txt").read_text().splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                if key in build:
                    raise RuntimeError("Duplicate build receipt field")
                build[key] = value
        pair.validate_receipts(actual_receipt, build, expected, head, expected_harness)
        gpu_path = source / pair.GPU
        if gpu_path.is_symlink() or not gpu_path.is_file():
            raise RuntimeError("Metro GPU must be a regular file")
        pair.validate_checkout(source, head)
        original = pair.git(source, "show", head + ":" + pair.GPU)
        pair.validate_result(original, gpu_path.read_bytes(), patch, policy, variant)
        changes = pair.git(source, "diff", "HEAD", "--name-only").decode().splitlines()
        if changes != [pair.GPU]:
            raise RuntimeError("Unexpected tracked Metro source changes")
        apk = apk_dir / variant / f"{variant}.apk"
        with apk.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        write_json(output / f"{variant}-validated-input.json", dict(expected, apk_sha256=digest))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "loom", "apk-dir", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    paths = {variant: getattr(args, variant).resolve() for variant in set(ORDER)}
    validate_pair_inputs(args.output, paths, args.apk_dir)
    shell("wm", "size", "1080x1920")
    shell("wm", "density", "420")
    for name, words in {
        "getprop": ("getprop",), "display": ("dumpsys", "display"), "surfaceflinger": ("dumpsys", "SurfaceFlinger"),
        "wm-size": ("wm", "size"), "wm-density": ("wm", "density"),
    }.items():
        capture(args.output / f"emulator-{name}.txt", shell, *words)
    capture(args.output / "adb-version.txt", adb, "version")
    capture(args.output / "adb-devices.txt", adb, "devices", "-l")
    capture(args.output / "emulator-version.txt", emulator, "-version")
    capture(args.output / "kvm.txt", emulator, "-accel-check")
    vulkan = args.output / "emulator-vulkan.json"
    capture(vulkan, shell, "cmd", "gpu", "vkjson")
    devices = json.loads(vulkan.read_text())["devices"]
    if not devices:
        raise RuntimeError("The running emulator exposes no Vulkan adapters")
    session = adb("emu", "avd", "name", capture_output=True, text=True).stdout.splitlines()[0].strip()
    identity = text_shell("cat", "/proc/sys/kernel/random/boot_id").strip()
    if not session or not identity:
        raise RuntimeError("Could not identify the single emulator")
    write_json(args.output / "emulator-identity.json", {"avd": session, "boot_id": identity, "order": ORDER})
    run_pair(args.output, paths, args.apk_dir, identity)


def run_pair(output, paths, apk_dir, identity):
    # Both sides use exactly the same install, Metro prime, cold process and
    # presentation proof path. This warms both sides before any timed trial.
    for variant in ("baseline", "loom"):
        if text_shell("cat", "/proc/sys/kernel/random/boot_id").strip() != identity:
            raise RuntimeError("The emulator changed before pair gate completion")
        run_trial(output / f"gate-{variant}", paths[variant],
                  apk_dir / variant / f"{variant}.apk", variant, 0, proof_only=True)
    write_json(output / "pair-init-gate.json", {
        "baseline": "PASS", "loom": "PASS",
        "cache_condition": "both sides gate-warmed, each trial reinstalls and Metro-primes before cold-process launch",
        "performance_claim": False,
    })
    for index, variant in enumerate(ORDER, 1):
        if text_shell("cat", "/proc/sys/kernel/random/boot_id").strip() != identity:
            raise RuntimeError("The emulator changed between trials")
        print(f"Trial {index}: {variant}", flush=True)
        run_trial(output / f"{index:02d}-{variant}", paths[variant],
                  apk_dir / variant / f"{variant}.apk", variant, index)


if __name__ == "__main__":
    main()
