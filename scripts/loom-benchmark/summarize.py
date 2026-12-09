#!/usr/bin/env python3
"""Summarize complete native-gated trials. Preserve raw evidence separately."""

import argparse
from collections import Counter
import csv
import json
import math
from pathlib import Path
import re
from statistics import median
import subprocess

from run import APP, ORDER, check_screenshot, events, proof

FRAME_SQL = f"""
SELECT f.surface_frame_token, f.layer_name, f.present_type, f.jank_type,
       f.ts + f.dur AS end_ns, f.dur AS duration_ns
FROM actual_frame_timeline_slice f
JOIN process p USING (upid)
WHERE p.name = '{APP}' AND f.surface_frame_token > 0 AND f.dur > 0
ORDER BY end_ns
"""


def percentile(values, fraction):
    if not values:
        raise ValueError("No samples")
    return sorted(values)[math.ceil(len(values) * fraction) - 1]


def gfx_durations(text):
    header = None
    times = {}
    for row in csv.reader(text.splitlines()):
        if row and row[0] == "---PROFILEDATA---":
            header = None
        elif row and row[:1] == ["Flags"]:
            header = row
        elif header and len(row) >= len(header) and row[0] == "0":
            record = dict(zip(header, row))
            vsync = int(record["IntendedVsync"])
            end = int(record["FrameCompleted"])
            if 0 < vsync < end < 2**63 - 1:
                times[vsync] = (end - vsync) / 1e6
    return list(times.values())


def surface_stats(text):
    declared = Counter()
    layers = Counter()
    presented = {}
    for row in csv.DictReader(text.splitlines()):
        kind = row["present_type"]
        declared[kind] += 1
        if not re.search(r"(?:on.?time|early|late) present", kind, re.I):
            continue
        layers[row["layer_name"]] += 1
        key = int(row["surface_frame_token"])
        prior = presented.get(key)
        if prior is None or int(row["duration_ns"]) > int(prior["duration_ns"]):
            presented[key] = row
    rows = list(presented.values())
    if not rows:
        raise ValueError("No presented app frames in SurfaceFlinger FrameTimeline")
    return {
        "surface_presented_frames": len(rows),
        "surface_frame_duration_p95_ms": percentile([int(row["duration_ns"]) / 1e6 for row in rows], 0.95),
        "surface_present_types_raw": dict(declared),
        "surface_layers_raw": dict(layers),
        "surface_presented_with_jank": sum(row["jank_type"] not in ("None", "", "[NULL]") for row in rows),
    }


def counter(text, pattern):
    match = re.search(pattern, text, re.M)
    if match is None:
        raise ValueError(f"Missing measurement matching {pattern}")
    return int(match[1])


def collect(directory, processor):
    trial = json.loads((directory / "trial.json").read_text())
    rows = events((directory / "logcat-final.txt").read_text())
    if any(row["state"] == "error" for row in rows):
        raise ValueError(f"Rust native status reported an error in {directory}")
    boundaries = json.loads((directory / "native-phase-boundaries.json").read_text())
    keys = ("cold", "initial", "seek", "fixture_remount", "end")
    starts = [boundaries[key] for key in keys]
    if starts[0] != 0 or starts[-1] > len(rows) or any(a >= b for a, b in zip(starts, starts[1:])):
        raise ValueError(f"Invalid native phase boundaries in {directory}")

    def phase(index, **criteria):
        result = proof(rows[:starts[index + 1]], after=starts[index], **criteria)
        if not result:
            raise ValueError(f"Incomplete native proof for {keys[index]} in {directory}")
        return result

    cold = phase(0)
    initial = phase(1, exclude_view=cold["view"], position=6000)
    phase(2, required_view=initial["view"], position=38000)
    remount = phase(3, exclude_view=initial["view"], position=81000)
    directions = {
        row["direction"] for row in rows[starts[1]:starts[2]]
        if row["state"] == "scroll" and row["view"] == initial["view"] and row["generation"] == initial["generation"]
    }
    if directions != {"1", "-1"}:
        raise ValueError(f"Missing a native scroll direction in {directory}")
    check_screenshot(directory / "portrait.png")
    check_screenshot(directory / "landscape.png", landscape=True)
    raw = directory / "surface-frames.csv"
    with raw.open("w") as out, (directory / "trace-processor.log").open("w") as err:
        subprocess.run(
            [str(processor), "query", str(directory / "frametimeline.perfetto-trace"), FRAME_SQL],
            check=True, stdout=out, stderr=err, timeout=50,
        )
    gfx = gfx_durations((directory / "gfxinfo.txt").read_text())
    startup = (directory / "cold-start.txt").read_text()
    return {
        **trial, **surface_stats(raw.read_text()),
        "cold_activity_total_ms": counter(startup, r"^TotalTime:\s*(\d+)"),
        "cold_activity_wait_ms": counter(startup, r"^WaitTime:\s*(\d+)"),
        "pss_before_kib": counter((directory / "meminfo-before.txt").read_text(), r"^\s*TOTAL PSS:\s*(\d+)"),
        "pss_after_kib": counter((directory / "meminfo-after.txt").read_text(), r"^\s*TOTAL PSS:\s*(\d+)"),
        "hwui_frames": len(gfx),
        "hwui_frame_completion_p95_ms": percentile(gfx, 0.95),
        "native_rust_frames_at_remount_gate": int(float(remount["samples"][-1]["frames"])),
    }


METRICS = {
    "cold_activity_total_ms": "Cold Android activity TotalTime (ms)",
    "cold_activity_wait_ms": "Cold Android activity WaitTime (ms)",
    "pss_before_kib": "PSS before workload (KiB)",
    "pss_after_kib": "PSS after workload (KiB)",
    "hwui_frames": "Valid HWUI frame samples",
    "hwui_frame_completion_p95_ms": "HWUI completion p95 (ms)",
    "surface_presented_frames": "Presented app FrameTimeline tokens",
    "surface_frame_duration_p95_ms": "App FrameTimeline duration p95 (ms)",
    "surface_presented_with_jank": "Presented FrameTimeline tokens with jank",
}


def report(directory, processor):
    rows = [
        collect(directory / f"{index:02d}-{variant}", processor)
        for index, variant in enumerate(ORDER, 1)
    ]
    for variant in set(ORDER):
        if len({row["apk_sha256"] for row in rows if row["variant"] == variant}) != 1:
            raise ValueError(f"APK changed between {variant} trials")
    for index, row in enumerate(rows, 1):
        if (row["trial"], row["variant"]) != (index, ORDER[index - 1]):
            raise ValueError(f"Unexpected trial order at trial {index}")
    if len({row["apk_sha256"] for row in rows}) != 2:
        raise ValueError("Expected distinct APKs for baseline and Loom")
    lines = [
        "# Loom Android emulator benchmark", "",
        "Three alternating paired trials on one emulator. Medians are descriptive.",
        "Cold launch covers Android's dev-client activity with Metro prewarmed.",
        "FrameTimeline and HWUI measure app frames. Rust counters are independent runtime gates.",
        "The baseline and Loom builds use different source and dependency versions.", "",
        "| Metric | Baseline median | Loom median | Paired median Loom minus baseline |",
        "| --- | ---: | ---: | ---: |",
    ]
    for key, label in METRICS.items():
        baseline = [row[key] for row in rows[::2]]
        loom = [row[key] for row in rows[1::2]]
        paired = [b - a for a, b in zip(baseline, loom)]
        lines.append(f"| {label} | {median(baseline):.2f} | {median(loom):.2f} | {median(paired):+.2f} |")
    (directory / "trials.json").write_text(json.dumps(rows, indent=2) + "\n")
    (directory / "summary.md").write_text("\n".join(lines) + "\n")


def self_test():
    assert percentile([3, 1, 2], 0.95) == 3
    assert gfx_durations(
        "---PROFILEDATA---\nFlags,FrameCompleted,IntendedVsync,\n"
        "0,3000000,1000000,\n1,4000000,1000000,\n0,9223372036854775807,2000000,\n---PROFILEDATA---"
    ) == [2]
    sample = "surface_frame_token,layer_name,present_type,jank_type,end_ns,duration_ns\n"
    sample += '1,"Activity, main",On-time Present,None,20000000,16000000\n'
    sample += '1,Other,Late Present,Buffer Stuffing,25000000,20000000\n'
    sample += '2,Other,Dropped Frame,SurfaceFlinger Scheduling,30000000,25000000\n'
    stats = surface_stats(sample)
    assert stats["surface_presented_frames"] == 1 and stats["surface_presented_with_jank"] == 1
    assert stats["surface_frame_duration_p95_ms"] == 20
    try:
        surface_stats(sample.splitlines()[0] + "\n2,Other,Dropped Frame,None,30000000,25000000")
    except ValueError:
        pass
    else:
        raise AssertionError("A dropped frame must not count as a present")
    log = "\n".join(
        "01-01 12:00:00.000 1 2 I KineSyncBench: " + state
        for state in (
            "state=track view=9 generation=2 lines=100", "state=ready view=9 generation=2",
            "state=anchor view=9 generation=2 sequence=3 position=38000",
            "state=presented view=9 generation=2 sequence=3",
            "state=metrics view=9 generation=2 sequence=3 frames=4 sampleNativeMs=800 width=500 height=800 presentCalls=4",
            "state=metrics view=9 generation=2 sequence=3 frames=5 sampleNativeMs=1800 width=500 height=800 presentCalls=5",
        )
    )
    assert proof(events(log), position=38000, required_view="9")["generation"] == "2"
    for invalid in (
        log.replace("lines=100", "lines=0"), log.replace("frames=4", "frames=0"),
        log.replace("state=ready", "state=waiting"), log.replace("state=presented", "state=waiting"),
        log.replace("state=metrics view=9", "state=metrics view=10"),
        log.replace("generation=2 sequence=3 frames=5", "generation=4 sequence=3 frames=5"),
        log.replace("frames=5", "frames=4"), "\n".join(log.splitlines()[:-1]),
        log + "\n01-01 I KineSyncBench: state=error view=9 generation=2",
        "I ReactNativeJS: KINESYNC_LAB_READY",
    ):
        assert proof(events(invalid)) is None
    assert proof(events(log), after=3, position=38000) is None
    assert proof(events(log), exclude_view="9") is None
    assert proof(events(log), position=6000) is None
    print("Benchmark parser and runtime gate self-tests passed.")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--self-test", action="store_true")
    cli.add_argument("--output", type=Path)
    cli.add_argument("--trace-processor", type=Path)
    args = cli.parse_args()
    if args.self_test:
        self_test()
    elif args.output and args.trace_processor:
        report(args.output, args.trace_processor.resolve())
    else:
        cli.error("use --self-test or provide --output and --trace-processor")


if __name__ == "__main__":
    main()
