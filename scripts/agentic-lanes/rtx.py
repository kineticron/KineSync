"""Native Windows Vulkan completion benchmark and exact approved replay check."""
import json
import math
import platform
import re
import statistics
from pathlib import Path

from evidence import Parser, artifact, digest, main, png_size, require


def validate(report, packet_hash):
    gpu = report["adapter"]
    require(report["status"] == "PASS" and gpu["name"] == "NVIDIA GeForce RTX 3060"
            and gpu["vendor"] == 0x10de and gpu["device"] > 0 and gpu["backend"] == "Vulkan"
            and gpu["device_type"] == "DiscreteGpu" and "nvidia" in gpu["driver"].lower()
            and re.search(r"\d", gpu["driver_info"]) and gpu["capabilities"] & 3 == 3,
            "need release build and verified NVIDIA RTX 3060 Vulkan adapter and driver")
    require(report["packet_sha256"] == packet_hash, "benchmark packet mismatch")
    values = sorted(row["completed_ms"] for row in report["samples"])
    if (len(values) != 100 or report["warmups"] != 10 or
            not all(math.isfinite(t) and t > 0 for t in values)):
        raise ValueError("invalid completion samples")
    report["nearest_rank_ms"] = {f"p{p}": values[p-1] for p in (50, 95, 99)}
    report["variance_ms2"] = statistics.pvariance(values)


def compare(run, manifest, golden, environment, capture):
    require(manifest and golden, "no independently approved golden and manifest")
    approval = artifact(manifest, ".json")
    baseline = artifact(golden, ".png")
    require(not any(p.is_relative_to(run.out.resolve()) for p in (approval, baseline)),
            "run outputs cannot supply their own approval")
    approved = json.loads(approval.read_text(encoding="utf-8"))
    run.data["approval_sha256"] = digest(approval)
    require(approved.get("approved") is True and approved.get("environment") == environment,
            "missing approval or environment mismatch")
    require(digest(baseline) == approved.get("png_sha256"), "approved PNG hash mismatch")
    if baseline.read_bytes() != capture.read_bytes():
        raise ValueError("PNG differs from approved bytes")


def drive(run, args):
    run.data["expected"] = "RTX 3060 Vulkan completion samples and matching approved replay PNG"
    require(platform.system() == "Windows", "requires native Windows")
    for value in (args.golden, args.approval):
        if value:
            require(not Path(value).resolve().is_relative_to(run.out.resolve()),
                    "golden inputs must be outside run outputs")
    packet = artifact(args.packet, ".json")
    require(packet.stat().st_size <= 2_000_000, "oversized packet")
    packet_hash = digest(packet)
    run.data["packet_sha256"] = packet_hash
    folder = Path(args.examples or "")
    bench = artifact(folder / "agentic-bench.exe", ".exe")
    replay = artifact(folder / "parity-capture.exe", ".exe")
    run.data["executables"] = {p.name: digest(p) for p in (bench, replay)}
    width, height = int(args.width), int(args.height)
    scale, time_ms = float(args.dpr), float(args.time_ms)
    require(128 <= width <= 4096 and 128 <= height <= 4096 and
            0.5 <= scale <= 4 and 0 <= time_ms <= 3600000, "invalid capture parameters")
    params = [packet, width, height, scale, time_ms]
    run.passed("benchmark")
    output = run.command(bench, *params, timeout=180)
    run.save("benchmark.txt", output.encode())
    report = json.loads(output.splitlines()[-1])
    run.data["adapter"] = report["adapter"]
    validate(report, packet_hash)
    run.json("timings.json", report)
    run.passed("replay")
    capture = run.out / "capture.png"
    for target in (capture, run.out / "capture.png.overlay.png"):
        require(not target.exists() and not target.is_symlink(), "occupied capture path")
    output = run.command(replay, *params, capture, timeout=120)
    run.save("replay.txt", output.encode())
    adapters = [line[9:] for line in output.splitlines() if line.startswith("Adapter: ")]
    require(adapters == [report["adapter"]["debug"]], "replay adapter changed")
    result = json.loads(output.splitlines()[-1])
    if (result["status"] != "PASS" or result["packet_sha256"] != packet_hash or
            result["missing_glyphs"] != 0 or result["nontransparent_pixels"] <= 0 or
            (result["width"], result["height"], result["time_ms"]) != (width, height, time_ms)
            or not math.isclose(result["dpr"], scale, rel_tol=1e-6)):
        raise ValueError("invalid production replay")
    for path in (capture, run.out / "capture.png.overlay.png"):
        if png_size(path.read_bytes()) != (width, height):
            raise ValueError("unexpected replay PNG dimensions")
        run.data["artifacts"][path.name] = digest(path)
    environment = dict(host=run.data["host"], machine=run.data["machine"],
                       adapter=report["adapter"], packet_sha256=packet_hash,
                       viewport=[width, height, result["dpr"]], time_ms=time_ms,
                       fonts=result["bundled_font_sha256"], diagnostics=result["font_diagnostics"])
    run.json("environment.json", environment)
    run.passed("golden")
    compare(run, args.approval, args.golden, environment, capture)


if __name__ == "__main__":
    parser = Parser(description=__doc__)
    for option in ("examples", "packet", "golden", "approval"):
        parser.add_argument("--" + option)
    for option, value in (("width", 1080), ("height", 1920), ("dpr", 3), ("time-ms", 3000)):
        parser.add_argument("--" + option, default=value)
    raise SystemExit(main(parser, ["inputs", "benchmark", "replay", "golden"], drive))
