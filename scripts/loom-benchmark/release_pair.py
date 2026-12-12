"""Whole v1.3.0 versus Loom candidate comparison on the Linux benchmark runner."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[2]
PREFIX = "scripts/loom-benchmark/"
GPU = "native/lyrics-renderer/src/gpu.rs"
VIEW = "ExpoLyrics/modules/kinesync-rust-lyrics/android/src/main/java/dev/kineticron/rustlyrics/KineSyncRustLyricsView.kt"
VENDOR = "vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz"
SOURCES = {
    "baseline": ("d932f8c4d093d3c19724292bc6312325d6b51d08", ["6259590bcad176590802f51e9bacd597347d43b6"]),
    "loom": ("e6ee17e3c644be47fd6c00d293356806bf2e98f8", ["f2f244c8e20dd858b6dd197fdf7e81f23a354c91"]),
}
GPU_RESULT = {
    "baseline": "368f553c72556f93d3e1d23c241608fd4a2391a039551cd938ba1e5dab3d0354",
    "loom": "fe1884e9bdbfd9a264ebbb4aa853a5acb47a1d69fdb99ac173d7e4725a23424b",
}

CARGO = "native/lyrics-renderer/Cargo.toml"
RUST_FEATURES = {"baseline": ["dev-render-metrics"], "loom": []}
PROBE_RESULT = {
    "baseline": "53d5e7113a4d00501363d8c64f1670cb9df87b05198d4a63edf57c5ca367349d",
    "loom": "c18619662c2be9e09a8abbfa7b44480a0bb7483397fe725853e46262bba7b75e",
}
# Native counters are diagnostic only. Both sides must prove successful current
# render submissions and use the same external FrameTimeline/HWUI measurements.
MEASUREMENT = "successful-present-samples+external-frametimeline-hwui-v1"


def rust_features(repo, variant):
    head, _ = SOURCES[variant]
    data = dependency(repo, head, CARGO).read_bytes()
    declared = tomllib.loads(data.decode())["features"]
    expected = ({"dev-render-metrics": [], "dev-frame-trace": ["dev-render-metrics"]}
                if variant == "baseline" else {"dev-frame-trace": []})
    if declared != expected:
        raise ValueError("Unexpected frozen Rust feature declarations")
    return {"cargo_manifest_sha256": sha(data),
            "rust_features": ",".join(RUST_FEATURES[variant]),
            "measurement": MEASUREMENT,
            "generated_view_sha256": PROBE_RESULT[variant],
            "native_metrics_comparable": "false"}


def rust_builder(harness, repo, variant, output):
    # Validate the source including its manifest again before selecting flags.
    expected = source_receipt(harness, repo, variant)
    builder = harness.build_dependency("scripts/build-rust-lyrics-android.sh").read_text()
    output.write_text(adapt_rust_builder(builder, variant))
    digest = sha(output.read_bytes())
    if digest != expected["rust_builder_sha256"]:
        raise ValueError("Generated Rust builder mismatch")
    return digest


def adapt_rust_builder(builder, variant):
    anchor = 'build --manifest-path "${crate}/Cargo.toml" --lib --release --locked'
    if builder.count(anchor) != 1:
        raise ValueError("Unexpected authenticated Rust builder command")
    features = RUST_FEATURES[variant]
    suffix = " --features " + ",".join(features) if features else ""
    return builder.replace(anchor, anchor + suffix)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.check_output(["git", "--no-replace-objects", "--no-optional-locks",
                                    "-c", "core.fsmonitor=false", "-C", str(root), *args], env=env)


def verify_head(root, expected):
    if not re.fullmatch("[0-9a-f]{40}", expected) or git(root, "rev-parse", "HEAD").strip() != expected.encode():
        raise ValueError("Expected exact external checkout identity")
    if git(root, "replace", "-l"):
        raise ValueError("Replacement objects are forbidden")


def checked_bytes(root, relative, expected, mode=0o644):
    path = root / relative
    if (path.resolve() != path or path.lstat().st_mode != (stat.S_IFREG | mode)
            or path.read_bytes() != expected):
        raise ValueError("Unexpected bytes or mode: " + relative)
    return path


def dependency(root, head, relative):
    entry = git(root, "ls-tree", head, "--", relative).decode().strip()
    if not re.fullmatch(r"100(644|755) blob [0-9a-f]{40}\t" + re.escape(relative), entry):
        raise ValueError("Untracked or nonregular dependency: " + relative)
    return checked_bytes(root, relative, git(root, "show", head + ":" + relative), int(entry[3:6], 8))


def load_policy():
    spec = importlib.util.spec_from_file_location("pair", ROOT / PREFIX / "android-pair-policy.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Harness:
    def __init__(self, root):
        self.root = root.absolute()
        self.head = os.environ["KINESYNC_EXPECTED_HARNESS_SHA"]
        if self.root != ROOT or self.head != os.environ["KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA"]:
            raise ValueError("Release comparison requires one coordinated build and runtime checkout")
        verify_head(ROOT, self.head)
        if git(ROOT, "status", "--porcelain", "--ignored"):
            raise ValueError("Dirty benchmark harness")
        if git(ROOT, "rev-parse", "refs/tags/v1.3.0^{commit}").strip().decode() != SOURCES["baseline"][0]:
            raise ValueError("Release tag mismatch")
        self.dependencies = {}
        for path in ("scripts/build-rust-lyrics-android.sh", ".github/workflows/loom-benchmark.yml"):
            self.build_dependency(path)
        for name in ("build.sh", "run.py", "release_pair.py", "release_probes.py",
                     "android-pair-policy.py", "android-pair-policy.patch", "android-pair-policy.json",
                     "retain-node-cleanup.cjs", "foojay.gradle", "prepare-foojay.sh", "summarize.py", "resources.py"):
            self.build_dependency(PREFIX + name)
        # Reuse the checked insertion, checkout and receipt primitives only.
        self.policy = load_policy()
        self.policy.validate_checkout(ROOT, self.head)
        self.patch = (ROOT / PREFIX / "android-pair-policy.patch").read_bytes()
        self.limits = self.policy.strict_json((ROOT / PREFIX / "android-pair-policy.json").read_bytes())

    def build_dependency(self, relative):
        path = dependency(self.root, self.head, relative)
        self.dependencies[relative] = {"sha256": sha(path.read_bytes()), "mode": oct(stat.S_IMODE(path.stat().st_mode))}
        return path


def verify_source(variant, head, parents):
    if (head, parents) != SOURCES[variant]:
        raise ValueError("Unexpected source or ordered parents")


def source_objects(repo, variant, head, policy, patch, limits):
    verify_source(variant, head, policy.parents(repo, head))
    original = git(repo, "show", head + ":" + GPU)
    if variant == "baseline":
        offset, block = policy.insertion(patch, original, limits)
        result = original[:offset] + block + original[offset:]
    else:
        result = original
    if sha(result) != GPU_RESULT[variant]:
        raise ValueError("Unexpected Android GPU postimage")
    return original, result


def source_receipt(harness, repo, variant, *, prepare=False):
    head, _ = SOURCES[variant]
    verify_head(repo, head)
    policy = harness.policy
    policy.validate_checkout(repo, head)
    if git(repo, "diff", "--cached", "--name-only", "HEAD"):
        raise ValueError("Staged source changes")
    extras = git(repo, "ls-files", "--others", "--directory", "-z").split(b"\0")
    allowed = set() if prepare else {
        b".benchmark-private/", b"ExpoLyrics/node_modules/", b"retained-instead-of-deleted/",
    }
    if set(extras) - allowed - {b""}:
        raise ValueError("Unexpected untracked source files")
    if prepare and git(repo, "diff", "--name-only", "HEAD"):
        raise ValueError("Dirty source before Android insertion")
    fields = verify_files(harness, repo, variant, prepare=prepare)
    changes = git(repo, "diff", "--name-only", "HEAD").decode().splitlines()
    if changes != ([GPU] if variant == "baseline" else []):
        raise ValueError("Unexpected tracked changes")
    return fields


def verify_files(harness, repo, variant, *, prepare):
    head, parents = SOURCES[variant]
    original, result = source_objects(repo, variant, head, harness.policy, harness.patch, harness.limits)
    fields = dict(schema_version="4", variant=variant, source_sha=head, source_parents=" ".join(parents),
                  harness_sha=harness.head, runtime_sha=harness.head, original_sha256=sha(original),
                  gpu_result_sha256=sha(result), canonical_patch_sha256=sha(harness.patch),
                  preparation="injected" if variant == "baseline" else "already-present")
    fields.update(rust_features(repo, variant))
    builder = dependency(ROOT, harness.head, "scripts/build-rust-lyrics-android.sh").read_text()
    fields["rust_builder_sha256"] = sha(adapt_rust_builder(builder, variant).encode())
    files = {"package": "ExpoLyrics/package.json", "lock": "ExpoLyrics/package-lock.json",
             "npmrc": "ExpoLyrics/.npmrc", "cargo": "native/lyrics-renderer/Cargo.lock", "view": VIEW}
    if variant == "loom":
        files["vendor"] = VENDOR
    for key, relative in files.items():
        fields[key + "_sha256"] = sha(dependency(repo, head, relative).read_bytes())
    target = checked_bytes(repo, GPU, original if prepare else result)
    if prepare and original != result:
        target.write_bytes(result)
    checked_bytes(repo, GPU, result)
    return fields


def validate_inputs(harness, output, paths, apk_dir):
    records = {}
    for variant in SOURCES:
        expected = source_receipt(harness, paths[variant], variant)
        records[variant] = validate_receipt(harness, output, variant, expected, apk_dir)
    report = dict(schema=4, measurement=MEASUREMENT, native_metrics_comparable=False,
                  instrumentation_asymmetry="baseline requires dev-render-metrics for Debug JNI; Loom has no such feature",
                  comparison="whole v1.3.0 release versus Loom candidate",
                  build_h=harness.head, runtime_h=harness.head, dependencies=harness.dependencies,
                  variants=records, same_runtime_transport_both_variants=True, performance_claim=False,
                  build_success_proven=False, build_exit_status_recovered=False)
    (output / "runtime-transport-attestation.json").write_text(json.dumps(report, indent=2) + "\n")


def validate_receipt(harness, output, variant, expected, apk_dir):
    metro = output / (variant + "-metro")
    receipt = harness.policy.strict_json((metro / "android-pair-policy.json").read_bytes())
    build = {}
    for line in (output / (variant + "-build-info.txt")).read_text().splitlines():
        key, sep, value = line.partition("=")
        if sep:
            if key in build:
                raise ValueError("Duplicate build receipt field")
            build[key] = value
    harness.policy.validate_receipts(receipt, build, expected, expected["source_sha"], harness.head)
    with (apk_dir / variant / f"{variant}.apk").open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if build.get("apk_sha256") != digest:
        raise ValueError("APK receipt hash mismatch")
    record = dict(expected, apk_sha256=digest)
    (output / (variant + "-validated-input.json")).write_text(json.dumps(record, indent=2) + "\n")
    return record


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("variant", choices=SOURCES)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--rust-builder", action="store_true")
    args = parser.parse_args()
    if args.rust_builder:
        rust_builder(Harness(ROOT), args.source.absolute(), args.variant, args.output)
        raise SystemExit(0)
    receipt = source_receipt(Harness(ROOT), args.source.absolute(), args.variant, prepare=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n")
