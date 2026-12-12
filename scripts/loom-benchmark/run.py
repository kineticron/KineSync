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
import shutil
import socket
import stat
import types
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
SERIAL = None
IS_WINDOWS = os.name == "nt"
TRANSPORT = None
PRESENT_SAMPLE_PROOF = False
ORDER = ("baseline", "loom") * 3


RUNTIME_PATHS = (
    "scripts/loom-benchmark/run.py",
    "scripts/loom-benchmark/windows_process.py",
    "scripts/loom-benchmark/runtime_transport.py",
    "scripts/loom-benchmark/windows-runtime-transport.json",
    "scripts/test/loom-benchmark-windows.py",
    "scripts/test/loom-benchmark-windows.test.cjs",
)


def safe_dependency(path):
    """Reject symlink/junction/reparse redirects in every existing component."""
    path = Path(path).expanduser()
    if ".." in path.parts:
        raise RuntimeError("Parent traversal in dependency path")
    path = path.absolute()
    for component in (*reversed(path.parents), path):
        info = component.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise RuntimeError("Redirected dependency path")
    return path


def transport_git(root, *args):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env["GIT_NO_REPLACE_OBJECTS"] = "1"
    return subprocess.run(
        ["git", "--no-replace-objects", "-C", str(root), *args],
        check=True, capture_output=True, env=env,
    ).stdout


def bootstrap_runtime():
    """The external reviewed runtime commit, never a self-declared hash, is trust."""
    root = safe_dependency(Path(__file__).absolute().parents[2])
    expected = os.environ.get("KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA", "")
    if not re.fullmatch(r"[0-9a-f]{40}", expected):
        raise RuntimeError("External reviewed runtime H is required")
    if transport_git(root, "rev-parse", "HEAD").decode().strip() != expected:
        raise RuntimeError("Runtime HEAD differs from external H")
    authenticated = {}
    for relative in RUNTIME_PATHS:
        path = safe_dependency(root / relative)
        mode = transport_git(root, "ls-tree", expected, "--", relative).decode()
        if not mode.startswith("100644 blob ") or mode.split("\t", 1)[-1].strip() != relative:
            raise RuntimeError("Runtime dependency mode mismatch")
        payload = path.read_bytes()
        if payload != transport_git(root, "show", expected + ":" + relative):
            raise RuntimeError("Runtime dependency differs from external H")
        authenticated[relative] = payload
    module = types.ModuleType("authenticated_runtime_transport")
    module.__file__ = str(root / "scripts/loom-benchmark/runtime_transport.py")
    exec(compile(authenticated["scripts/loom-benchmark/runtime_transport.py"],
                 module.__file__, "exec"), module.__dict__)
    return module.Transport(root, expected, authenticated, safe_dependency, transport_git)


def command(args, *, timeout=30, **kwargs):
    return subprocess.run(args, check=True, timeout=timeout, **kwargs)


def sdk_binary(directory, name, *, path_fallback=False):
    filename = name + (".exe" if IS_WINDOWS else "")
    for key in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        root = os.environ.get(key)
        if root:
            binary = Path(root).expanduser().resolve() / directory / filename
            if binary.is_file() and os.access(binary, os.X_OK):
                return str(binary)
    if path_fallback:
        binary = shutil.which(filename)
        if binary:
            return binary
    raise FileNotFoundError(f"No executable SDK {name} under ANDROID_HOME or ANDROID_SDK_ROOT")


def adb_args(*args):
    if not IS_WINDOWS:
        return ["adb", *args]
    if not SERIAL or not re.fullmatch(r"emulator-[0-9]+", SERIAL):
        raise RuntimeError("An explicit Android emulator serial is required")
    return [sdk_binary("platform-tools", "adb", path_fallback=True), "-s", SERIAL, *args]


def adb(*args, **kwargs):
    return command(adb_args(*args), **kwargs)


def emulator(*args, **kwargs):
    return command([sdk_binary("emulator", "emulator"), *args], **kwargs)


def verify_target(expected_avd):
    # Read-only checks must precede display changes, logcat clearing or uninstall.
    if adb("get-state", capture_output=True, text=True).stdout.strip() != "device":
        raise RuntimeError("The selected emulator is not ready")
    avd = adb("emu", "avd", "name", capture_output=True, text=True).stdout.splitlines()[0].strip()
    if expected_avd and avd != expected_avd:
        raise RuntimeError(f"Wrong AVD: expected {expected_avd!r}, observed {avd!r}")
    if IS_WINDOWS and (not expected_avd or not expected_avd.startswith("kinesync-bench-")):
        raise RuntimeError("Windows trials require a dedicated kinesync-bench- AVD")
    return avd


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
          landscape=False, samples_after=None, present_samples=None):
    """Prove the current view presented and advanced after the qualifying event."""
    if present_samples is None:
        present_samples = PRESENT_SAMPLE_PROOF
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
                elif state == ("presentSample" if present_samples else "metrics") and presented and index >= (samples_after or after):
                    fields = ("sampleNativeMs", "width", "height", "presentCalls")
                    increasing = ("sampleNativeMs", "presentCalls")
                    if not present_samples:
                        fields += ("frames",)
                        increasing += ("frames",)
                    values = {field: float(row[field]) for field in fields}
                    sampled, width, height, calls = (values[field] for field in fields[:4])
                    if (not all(math.isfinite(value) and value > 0 for value in values.values())
                            or sampled <= max(float(anchor["nativeMs"]), float(presented["nativeMs"]))
                            or (landscape and width <= height)):
                        samples = []
                        continue
                    if samples and any(float(row[field]) <= float(samples[-1][field])
                                       for field in increasing):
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
def metro_process(args, **kwargs):
    if IS_WINDOWS:
        if TRANSPORT is None:
            raise RuntimeError("Runtime transport not authenticated")
        module = TRANSPORT.load_windows()
        with module.contained_process(args, **kwargs) as process:
            yield process
    else:
        with subprocess.Popen(args, start_new_session=True, **kwargs) as process:
            try:
                yield process
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()


def check_metro_port():
    # Never adopt or stop another Metro already listening on this port.
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", PORT))


@contextlib.contextmanager
def metro(source, variant, path):
    if TRANSPORT is None:
        raise RuntimeError("Runtime transport not authenticated")
    hook = TRANSPORT.build_dependency("scripts/loom-benchmark/retain-node-cleanup.cjs")
    env = {
        **os.environ,
        "CI": "1",
        "EXPO_OFFLINE": "1",
        "EXPO_NO_TELEMETRY": "1",
        "KINESYNC_ISOLATED_LYRICS_LAB": "1",
        "KINESYNC_RENDERER": "loom" if variant == "loom" else "fabric",
        "KINESYNC_PRIVATE_ROOT": str(source),
        "NODE_OPTIONS": "--require=" + str(hook),
        "HOME": str(source / ".benchmark-private/home"),
        "TMPDIR": str(source / ".benchmark-private/tmp"),
        "TMP": str(source / ".benchmark-private/tmp"),
        "TEMP": str(source / ".benchmark-private/tmp"),
        "npm_config_cache": str(source / ".benchmark-private/npm-cache"),
    }
    if IS_WINDOWS:
        check_metro_port()
        node = shutil.which("node.exe")
        if not node:
            raise FileNotFoundError("Node executable not found")
        # Reauthenticate the frozen hook immediately before Node executes it.
        hook = TRANSPORT.build_dependency("scripts/loom-benchmark/retain-node-cleanup.cjs")
        env["NODE_OPTIONS"] = "--require=" + json.dumps(str(hook))
    else:
        node = "node"
    with path.open("wb") as log, metro_process(
        [node, "node_modules/expo/bin/cli", "start", "--dev-client", "--localhost", "--port", str(PORT)],
        cwd=source / "ExpoLyrics", env=env, stdout=log, stderr=subprocess.STDOUT,
    ) as process:
        def online():
            if process.poll() is not None:
                raise RuntimeError(f"Metro stopped. See {path}")
            try:
                with urlopen(f"http://127.0.0.1:{PORT}/status", timeout=2) as response:
                    return True if b"packager-status:running" in response.read() else None
            except OSError:
                return None

        poll(online, "Metro to become available")
        yield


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
        adb_args("shell", "-T", "perfetto", "--txt", "-c", "-", "-o", target),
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
    write_json(directory / "trial.json", {"variant": variant, "trial": index, "apk_sha256": apk_hash,
                                                "native_proof": "present-samples-v1" if PRESENT_SAMPLE_PROOF else "rust-metrics-v1"})
    shell("wm", "user-rotation", "lock", "0")
    time.sleep(1)
    subprocess.run(adb_args("uninstall", APP), capture_output=True, timeout=30)
    capture(directory / "install.txt", adb, "install", str(apk), timeout=90)
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    adb("logcat", "-c")
    with (directory / "logcat.txt").open("wb") as logcat, subprocess.Popen(
        adb_args("logcat", "-v", "threadtime"), stdout=logcat, stderr=subprocess.STDOUT,
    ) as logger:
        try:
            with metro(source, variant, directory / "metro.log"):
                # Prime each Metro before measuring a cold Android process launch.
                dev_url = "expolyrics://expo-development-client/?url=" + quote(f"http://127.0.0.1:{PORT}", safe="")
                launch(dev_url, directory / "prime-start.txt")
                poll(lambda: proof(native_events()), "native proof during Metro warmup")
                shell("am", "force-stop", APP)
                process = subprocess.run(adb_args("shell", "pidof", APP), capture_output=True, timeout=10)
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
                subprocess.run(adb_args("exec-out", "screencap", "-p"), stdout=stream, check=False, timeout=10)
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


def validate_pair_inputs(output, paths, apk_dir, *, build_output=None):
    """Verify both variant source overlays and exact invocation H before device actions."""
    if TRANSPORT is None:
        raise RuntimeError("Runtime transport not authenticated")
    harness_root = TRANSPORT.build_root
    helper_path = TRANSPORT.build_dependency("scripts/loom-benchmark/android-pair-policy.py")
    pair = TRANSPORT.load_build_policy()
    expected_harness = os.environ.get("KINESYNC_EXPECTED_HARNESS_SHA", "")
    policy_bytes = TRANSPORT.build_dependency("scripts/loom-benchmark/android-pair-policy.json").read_bytes()
    patch = TRANSPORT.build_dependency("scripts/loom-benchmark/android-pair-policy.patch").read_bytes()
    child_bytes = TRANSPORT.build_dependency("scripts/loom-benchmark/android-pair-child.json").read_bytes()
    policy = pair.provenance(harness_root, expected_harness, policy_bytes, patch, child_bytes)
    receipts = build_output if build_output is not None else output
    for variant in ("baseline", "loom"):
        record = policy["variants"][variant]
        source = paths[variant]
        head = pair.git(source, "rev-parse", "HEAD").decode().strip()
        if head != record["source_sha"] or pair.parents(source, head) != record["parents"]:
            raise RuntimeError("immutable original source identity mismatch")
        actual_receipt = pair.strict_json((receipts / f"{variant}-metro/android-pair-policy.json").read_bytes())
        expected = pair.receipt(policy, policy_bytes, variant, expected_harness, helper_path.read_bytes())
        build = {}
        for line in (receipts / f"{variant}-build-info.txt").read_text().splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                if key in build:
                    raise RuntimeError("Duplicate build receipt field")
                build[key] = value
        pair.validate_receipts(actual_receipt, build, expected, head, expected_harness)
        gpu_path = safe_dependency(source / pair.GPU)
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
    global SERIAL, PORT, TRANSPORT, PRESENT_SAMPLE_PROOF
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "loom", "apk-dir", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--release-pair", action="store_true", help="Linux v1.3.0 versus pinned candidate")
    parser.add_argument("--build-harness", type=Path, required=True)
    parser.add_argument("--build-output", type=Path, help="Original H6 receipt directory, read only")
    parser.add_argument("--serial", default=os.environ.get("ANDROID_SERIAL"))
    parser.add_argument("--expected-avd")
    parser.add_argument("--metro-port", type=int, default=8081)
    args = parser.parse_args()
    if IS_WINDOWS:
        if not args.serial or not re.fullmatch(r"emulator-[0-9]+", args.serial):
            parser.error("--serial emulator-NNNN is required on Windows")
        if not args.expected_avd or not args.expected_avd.startswith("kinesync-bench-"):
            parser.error("--expected-avd kinesync-bench-NAME is required on Windows")
        if args.output.exists():
            parser.error("Windows evidence requires a fresh output directory")
    if not 1024 <= args.metro_port <= 65535:
        parser.error("--metro-port must be between 1024 and 65535")
    SERIAL, PORT = args.serial, args.metro_port
    PRESENT_SAMPLE_PROOF = args.release_pair
    if args.release_pair:
        if IS_WINDOWS or args.build_output is not None:
            parser.error("Release comparison requires Linux and same-run receipts")
        root = safe_dependency(Path(__file__).absolute().parents[2])
        expected = os.environ.get("KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA", "")
        if (not re.fullmatch(r"[0-9a-f]{40}", expected)
                or transport_git(root, "rev-parse", "HEAD").decode().strip() != expected):
            raise RuntimeError("Release runtime HEAD differs from external identity")
        relative = "scripts/loom-benchmark/release_pair.py"
        helper = safe_dependency(root / relative)
        payload = transport_git(root, "show", expected + ":" + relative)
        if helper.read_bytes() != payload:
            raise RuntimeError("Modified release policy")
        release = types.ModuleType("release_pair")
        release.__file__ = str(helper)
        exec(compile(payload, str(helper), "exec"), release.__dict__)
        TRANSPORT = release.Harness(safe_dependency(args.build_harness))
    else:
        TRANSPORT = bootstrap_runtime()
        TRANSPORT.bind_build(args.build_harness)
    paths = {variant: safe_dependency(getattr(args, variant)) for variant in set(ORDER)}
    args.output.mkdir(parents=True, exist_ok=not IS_WINDOWS)
    if args.release_pair:
        release.validate_inputs(TRANSPORT, args.output, paths, args.apk_dir)
    else:
        validate_pair_inputs(args.output, paths, args.apk_dir, build_output=args.build_output)
        TRANSPORT.write_attestation(args.output)
    if IS_WINDOWS:
        avd = verify_target(args.expected_avd)
        check_metro_port()
        write_json(args.output / "target.json", {"serial": SERIAL, "avd": avd, "metro_port": PORT})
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
