"""Bounded, dedicated BlueStacks integration capture."""
import csv
import hashlib
import json
import os
import platform
import re
import subprocess
import time
from pathlib import Path

from evidence import Blocked, Parser, artifact, digest, main, png_size, require

PACKAGE = "dev.kineticron.KineSync"
PROTECTED_INSTANCES = frozenset(("nougat32", "tiramisu64"))
# Read-only RA-WINDOWS host inventory, including configured and active endpoints.
PROTECTED_PORTS = frozenset((5555, 5556))


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate allowlist key")
        result[key] = value
    return result


def host_binding(path, instance, serial):
    """Read the live host config only. Never create, edit or repair it."""
    content = path.read_bytes()
    text = content.decode("utf-8-sig")
    instances, mappings = set(), {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith(("#", ";")):
            continue
        if not line.startswith("bst.instance."):
            continue
        entry = re.fullmatch(r'bst\.instance\.([A-Za-z0-9_]{1,64})\.([^=\s]+)=(.*)', line)
        require(entry is not None, "malformed host instance entry")
        name, key, value = entry.groups()
        instances.add(name)
        if key not in ("adb_port", "status.adb_port"):
            continue
        require((name, key) not in mappings, "duplicate host endpoint mapping")
        port = re.fullmatch(r'"([1-9][0-9]{0,4})"', value)
        require(port is not None and 1024 <= int(port[1]) <= 65535,
                "invalid host endpoint mapping")
        mappings[name, key] = int(port[1])
    require(instance in instances and
            all(name in instances for name in ("Nougat32", "Tiramisu64")),
            "missing selected or protected host instance")
    require(len({name.casefold() for name in instances}) == len(instances),
            "ambiguous host instance names")
    require(all((name, key) in mappings for name in instances
                for key in ("adb_port", "status.adb_port")), "missing host endpoint mapping")
    selected = int(serial.split(":")[1])
    require(all(mappings[instance, key] == selected
                for key in ("adb_port", "status.adb_port")), "host instance serial mismatch")
    require(selected not in PROTECTED_PORTS and
            not any(port == selected for (name, _), port in mappings.items() if name != instance),
            "endpoint belongs to a protected or different host instance")
    return dict(config_sha256=hashlib.sha256(content).hexdigest(),
                instance=instance, adb_port=selected)


SOFTWARE = re.compile(r"swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|"
                      r"\bwarp\b|\bcpu\b|device_type_cpu|swrast|emulator opengl|microsoft basic|mesa offscreen", re.I)
HARDWARE = re.compile(r"\b(nvidia|geforce|radeon|adreno|mali|powervr|intel.*(?:graphics|iris|arc))\b", re.I)


def graphics(surface, vulkan):
    gles = re.findall(r"^\s*GLES:[ \t]*([^\r\n]+)", surface, re.M | re.I)
    require(len(gles) == 1 and not SOFTWARE.search(gles[0] + "\n" + vulkan),
            "missing or ambiguous GLES, or software graphics")
    fields = gles[0].split(",")
    require(len(fields) >= 2 and HARDWARE.search(fields[1]), "unknown GLES renderer")
    try:
        inventory = json.loads(vulkan)
    except ValueError as exc:
        raise Blocked("unreadable guest Vulkan inventory") from exc

    def identities(value):
        if isinstance(value, list):
            for item in value:
                yield from identities(item)
        if isinstance(value, dict):
            if "deviceName" in value:
                yield value
            for item in value.values():
                yield from identities(item)

    devices = list(identities(inventory))
    require(len(devices) == 1 and isinstance(devices[0]["deviceName"], str)
            and HARDWARE.search(devices[0]["deviceName"])
            and devices[0].get("deviceType") in (1, 2, "VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU",
                                                "VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU"),
            "need one identified hardware Vulkan device")
    return dict(gles=gles[0], vulkan=devices[0]["deviceName"])


def frames(text, pid):
    """Key valid completed HWUI frames by intended vsync, excluding flagged rows."""
    sections = text.split("---PROFILEDATA---")
    require(re.search(r"Graphics info for pid " + pid + r"\s+\[" + re.escape(PACKAGE) + r"\]", text)
            and len(sections) >= 3 and len(sections) % 2, "missing PID or framestats")
    result = {}
    for section in sections[1::2]:
        rows = csv.DictReader(section.strip().splitlines())
        require({"Flags", "IntendedVsync", "FrameCompleted"} <= set(rows.fieldnames or []),
                "unsupported gfxinfo columns")
        for row in rows:
            start, end = int(row["IntendedVsync"]), int(row["FrameCompleted"])
            if int(row["Flags"]) == 0 and 0 < start < end < 2**63 - 1:
                result[start] = max(end, result.get(start, 0))
    return result


def drive(run, args):
    require(isinstance(args.instance, str) and
            re.fullmatch(r"[A-Za-z0-9_]{1,64}", args.instance) and
            args.instance.casefold() not in PROTECTED_INSTANCES,
            "protected or invalid instance")
    serial = args.serial or ""
    require(re.fullmatch(r"127\.0\.0\.1:[1-9]\d{0,4}", serial) and
            1024 <= int(serial.split(":")[1]) <= 65535, "explicit loopback serial required")
    allowlist = artifact(args.allowlist, ".json")
    try:
        identity = json.loads(allowlist.read_text(encoding="utf-8-sig"),
                              object_pairs_hook=unique_object)
    except ValueError as exc:
        raise Blocked("invalid allowlist") from exc
    require(isinstance(identity, dict) and identity.get("dedicated") is True and
            isinstance(identity.get("android_id"), str),
            "missing dedicated assertion or guest token")
    require(re.fullmatch(r"[A-Za-z0-9_]{1,64}", args.instance or "") and
            identity.get("instance") == args.instance and identity.get("serial") == serial and
            re.fullmatch("[0-9a-f]{16}", identity["android_id"]) and
            identity["android_id"] not in ("0000000000000000", "9774d56d682e549c"),
            "dedicated instance allowlist mismatch")
    config = artifact(args.host_config, ".conf")
    program_data = Path(os.environ.get("PROGRAMDATA", ""))
    require(program_data.is_absolute() and config == (
        program_data / "BlueStacks_nxt" / "bluestacks.conf").resolve(),
        "must read the live ProgramData BlueStacks_nxt host config")
    run.data["host_binding"] = host_binding(config, args.instance, serial)
    apk = artifact(args.apk, ".apk")
    player, adb = artifact(args.player, ".exe"), artifact(args.adb, ".exe")
    require(player.name.lower() == "hd-player.exe" and adb.name.lower() in ("hd-adb.exe", "adb.exe"),
            "expected BlueStacks player and adb")
    run.data.update(apk_sha256=digest(apk), package=PACKAGE, instance=args.instance,
                    expected="dedicated guest, hardware GLES and Vulkan, verified install and captures")
    require(platform.system() == "Windows", "requires native Windows BlueStacks")
    run.data["allowlist_sha256"] = digest(allowlist)
    if args.aapt:
        badging = run.command(artifact(args.aapt, ".exe"), "dump", "badging", apk)
        require(re.search(r"^package: name='" + re.escape(PACKAGE) + "'", badging, re.M),
                "unexpected APK package")
    else:
        require(args.package == PACKAGE, "supply aapt or explicitly attest the known package")
    run.passed("identity")
    require(digest(config) == run.data["host_binding"]["config_sha256"],
            "host config changed during preflight")
    start = [str(player), "--instance", args.instance]
    process = subprocess.Popen(start, cwd=player.parent, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run.data["player"] = dict(argv=start, pid=process.pid)

    def device(*cmd, **kwargs):
        return run.command(adb, "-s", serial, *cmd, **kwargs)

    def shell(*cmd):
        return device("shell", *cmd)

    for _ in range(12):
        if process.poll() not in (None, 0):
            raise RuntimeError("BlueStacks startup failed")
        reply = device("connect", serial, timeout=5)
        if reply in ("connected to " + serial, "already connected to " + serial):
            if shell("getprop", "sys.boot_completed") == "1":
                break
        time.sleep(2)
    else:
        raise Blocked("dedicated guest did not boot")

    def authenticate():
        require(device("get-serialno") == serial and
                shell("settings", "get", "secure", "android_id") == identity["android_id"],
                "guest identity mismatch")

    authenticate()
    run.passed("graphics")
    surface = shell("dumpsys", "SurfaceFlinger")
    run.save("surface.txt", surface.encode())
    try:
        vk = shell("cmd", "gpu", "vkjson")
    except subprocess.CalledProcessError as exc:
        raise Blocked("guest Vulkan inventory unavailable") from exc
    run.save("vulkan.txt", vk.encode())
    run.data["graphics"] = graphics(surface, vk)
    run.data["abi"] = shell("getprop", "ro.product.cpu.abilist")
    run.passed("install")
    authenticate()
    require(digest(apk) == run.data["apk_sha256"], "APK changed")
    if "Success" not in device("install", "-r", apk, timeout=120).splitlines():
        raise RuntimeError("install failed")
    installed = shell("pm", "path", PACKAGE)
    require(re.fullmatch(r"package:/data/app/[\w./=+~-]+/base\.apk", installed), "missing base APK")
    hashes = shell("sha256sum", installed[8:]).split()
    run.data["installed_sha256"] = hashes[0] if hashes else None
    require(run.data["installed_sha256"] == run.data["apk_sha256"],
            "installed APK hash differs")
    run.passed("launch")
    activity = shell("cmd", "package", "resolve-activity", "--brief", "-a",
                     "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", PACKAGE)
    component = activity.splitlines()[-1] if activity else ""
    require(re.fullmatch(re.escape(PACKAGE) + r"/[.\w]+", component), "no safe launcher")
    since = shell("date", "+%s")
    require(re.fullmatch(r"\d{10}", since), "invalid guest time")
    authenticate()
    launch = shell("am", "start", "-W", "-n", component)
    run.save("launch.txt", launch.encode())
    if not re.search(r"^Status: ok\s*$", launch, re.M):
        raise RuntimeError("launch failed")
    pid = shell("pidof", PACKAGE)
    require(re.fullmatch("[1-9][0-9]*", pid), "no unique process")
    run.data.update(pid=pid, since_epoch=since, component=component)
    run.passed("capture")

    def session():
        authenticate()
        require(shell("pidof", PACKAGE) == pid, "process changed")

    def sample(label):
        session()
        stats = shell("dumpsys", "gfxinfo", PACKAGE, "framestats")
        run.save(label + ".txt", stats.encode())
        return stats

    def collect_log():
        session()
        log = device("logcat", "-d", "-v", "epoch", "--pid=" + pid, "-T", since + ".000", raw=True)
        run.save("logcat.txt", log)
        run.data["steps"]["logcat"] = "PASS"

    try:
        before = sample("before")
        sizes = re.findall(r"(?:Physical|Override) size: (\d+)x(\d+)", shell("wm", "size"))
        require(sizes, "unknown display size")
        expected = sorted(map(int, sizes[-1]))
        for i in range(3):
            time.sleep(1)
            session()
            png = device("exec-out", "screencap", "-p", raw=True)
            run.save(f"screen-{i}.png", png)
            size = png_size(png)
            if sorted(size) != expected:
                raise ValueError("screen dimensions disagree with display")
            run.data.setdefault("screens", []).append(dict(size=size, utc=time.time()))
        run.passed("framestats")
        after = sample("after")
        session()
        cutoff = max(frames(before, pid), default=0)
        samples = [(start, end) for start, end in sorted(frames(after, pid).items()) if start > cutoff]
        run.json("frames.json", dict(unit="ns", intended_vsync_and_completed=samples))
        require(samples, "no new completed HWUI frames")
        run.passed("logcat")
    except Exception:
        if "screens" not in run.data:
            try:
                session()
                png = device("exec-out", "screencap", "-p", raw=True)
                run.save("failure.png", png)
                run.data["failure_size"] = png_size(png)
            except Exception as exc:
                run.data["screenshot_error"] = str(exc)
        try:
            collect_log()
        except Exception as exc:
            run.data["steps"]["logcat"] = "FAIL"
            run.data["log_error"] = str(exc)
        raise
    collect_log()


STEPS = ["inputs", "identity", "graphics", "install", "launch", "capture", "framestats", "logcat"]


if __name__ == "__main__":
    parser = Parser(description=__doc__)
    for option in ("serial", "instance", "allowlist", "host-config", "player", "adb", "apk", "aapt", "package"):
        parser.add_argument("--" + option)
    raise SystemExit(main(parser, STEPS, drive))
