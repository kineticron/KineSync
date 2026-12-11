#!/usr/bin/env python3
"""Strict per-variant Android source overlay and separate exact child attestation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

GPU = "native/lyrics-renderer/src/gpu.rs"
SOURCES = {"baseline": "630b3f75146f6dad7f49cd98284f72f1d0cdc0e2",
           "loom": "951b97e6036c2e5a6bf3f13df4dfbeca221ca699"}
CHILD = "f6d58d65ecf148705421c6ee085bb660ebf041c7"
APPROVED_PATHS = {
    GPU, "scripts/test/run-tests.test.cjs",
    "ExpoLyrics/scripts/check-rust-reveal-touch.cjs",
    "scripts/test/ios-dev-ci.test.cjs",
    "scripts/build-rust-lyrics-android.sh",
    ".github/workflows/loom-benchmark.yml",
    "scripts/loom-benchmark/build.sh",
    "scripts/loom-benchmark/prepare-foojay.sh",
    "scripts/loom-benchmark/run.py",
    "scripts/loom-benchmark/android-pair-policy.json",
    "scripts/loom-benchmark/android-pair-policy.patch",
    "scripts/loom-benchmark/android-pair-policy.py",
    "scripts/loom-benchmark/android-pair-child.json",
    "scripts/loom-benchmark/retain-node-cleanup.cjs",
    "scripts/test/android-pair-policy.test.py",
    "scripts/test/android-pair-gate.test.py",
    "scripts/test/android-pair-retention.test.py",
}


def git(root, *args, data=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0")
    return subprocess.run(
        ["git", "--no-optional-locks", "-c", "core.fsmonitor=false",
         "-c", "core.hooksPath=/dev/null", "-c", "maintenance.auto=false",
         "-c", "gc.auto=0", "-C", str(root), *args],
        input=data, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        check=True).stdout


def sha(data):
    return hashlib.sha256(data).hexdigest()


def blob(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def strict_json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = value
        return result
    return json.loads(data, object_pairs_hook=pairs)


def keys(value, expected):
    if not isinstance(value, dict) or set(value) != set(expected):
        raise ValueError("invalid exact schema")


def pin(value, length=40):
    if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{" + str(length) + "}", value):
        raise ValueError("invalid pin")
    return value


def parents(root, commit):
    raw = git(root, "cat-file", "commit", commit)
    return [line[7:].decode("ascii") for line in raw.split(b"\n\n", 1)[0].splitlines()
            if line.startswith(b"parent ")]


def validate_policy(policy):
    keys(policy, ("schema_version", "patch_commit", "patch_sha256",
                  "android_block_sha256", "child_attestation_sha256", "variants"))
    if type(policy["schema_version"]) is not int or policy["schema_version"] != 2:
        raise ValueError("invalid schema version")
    for key in ("patch_commit", "patch_sha256", "android_block_sha256", "child_attestation_sha256"):
        pin(policy[key], 40 if key == "patch_commit" else 64)
    keys(policy["variants"], SOURCES)
    for variant, record in policy["variants"].items():
        keys(record, ("source_sha", "parents", "original_blob", "original_sha256",
                      "result_blob", "result_sha256"))
        for key in ("source_sha", "original_blob", "original_sha256", "result_blob", "result_sha256"):
            pin(record[key], 64 if key.endswith("sha256") else 40)
        if record["source_sha"] != SOURCES[variant]:
            raise ValueError("unexpected immutable source")
        if not isinstance(record["parents"], list) or not record["parents"]:
            raise ValueError("missing ordered parents")
        for parent in record["parents"]:
            pin(parent)


def insertion(patch, original, policy):
    if sha(patch) != policy["patch_sha256"]:
        raise ValueError("canonical patch mismatch")
    lines = patch.splitlines(keepends=True)
    if [l.rstrip(b"\n") for l in lines if l.startswith(b"diff --git ")] != [
            ("diff --git a/" + GPU + " b/" + GPU).encode()]:
        raise ValueError("unexpected patch path")
    for prefix, expected in ((b"--- ", "--- a/" + GPU), (b"+++ ", "+++ b/" + GPU)):
        if [l.rstrip(b"\n") for l in lines if l.startswith(prefix)] != [expected.encode()]:
            raise ValueError("unexpected patch path header")
    if any(l.startswith((b"rename ", b"copy ", b"new file ", b"deleted file ",
                         b"old mode ", b"new mode ", b"GIT binary")) for l in lines):
        raise ValueError("patch metadata change")
    locations = [i for i, l in enumerate(lines) if l.startswith(b"@@ ")]
    if len(locations) != 1:
        raise ValueError("expected one canonical insertion hunk")
    body = lines[locations[0] + 1:]
    if not body or any(not l.startswith((b" ", b"+")) for l in body):
        raise ValueError("not an insertion-only patch")
    context = b"".join(l[1:] for l in body if l.startswith(b" "))
    added = b"".join(l[1:] for l in body if l.startswith(b"+"))
    if (sha(added) != policy["android_block_sha256"]
            or not added.startswith(b'        #[cfg(target_os = "android")]\n')
            or not added.endswith(b"        }\n")
            or original.count(context) != 1 or original.count(added)):
        raise ValueError("Android block or exact unique preimage context mismatch")
    first = next(i for i, l in enumerate(body) if l.startswith(b"+"))
    last = max(i for i, l in enumerate(body) if l.startswith(b"+"))
    if any(not l.startswith(b"+") for l in body[first:last + 1]):
        raise ValueError("noncontiguous insertion")
    offset = original.index(context) + len(b"".join(l[1:] for l in body[:first]))
    return offset, added


def validate_result(original, result, patch, policy, variant):
    record = policy["variants"][variant]
    if sha(original) != record["original_sha256"] or blob(original) != record["original_blob"]:
        raise ValueError("original GPU bytes mismatch")
    offset, added = insertion(patch, original, policy)
    if result != original[:offset] + added + original[offset:]:
        raise ValueError("bytes outside exact Android insertion changed")
    if sha(result) != record["result_sha256"] or blob(result) != record["result_blob"]:
        raise ValueError("per-variant whole postimage mismatch")


def validate_child(harness, child_bytes, policy):
    if sha(child_bytes) != policy["child_attestation_sha256"]:
        raise ValueError("child attestation digest mismatch")
    child = strict_json(child_bytes)
    keys(child, ("schema_version", "child_commit", "child_tree", "ordered_parents",
                 "changed_path", "old_mode", "new_mode", "old_blob", "new_blob",
                 "diff_sha256", "gpu_blob", "gpu_sha256"))
    if type(child["schema_version"]) is not int or child["schema_version"] != 1:
        raise ValueError("invalid child schema version")
    for key in ("child_commit", "child_tree", "old_blob", "new_blob", "diff_sha256", "gpu_blob", "gpu_sha256"):
        pin(child[key], 64 if key.endswith("sha256") else 40)
    if (child["child_commit"] != CHILD or child["ordered_parents"] != [SOURCES["loom"]]
            or child["changed_path"] != "scripts/test/run-tests.test.cjs"
            or child["old_mode"] != "100644" or child["new_mode"] != "100644"):
        raise ValueError("unexpected exact child envelope")
    if parents(harness, CHILD) != child["ordered_parents"]:
        raise ValueError("child ordered parents mismatch")
    tree = git(harness, "rev-parse", CHILD + "^{tree}").decode().strip()
    if tree != child["child_tree"]:
        raise ValueError("child tree mismatch")
    raw = git(harness, "diff-tree", "--no-commit-id", "--raw", "--no-abbrev", "-r", CHILD).decode()
    expected = (":100644 100644 " + child["old_blob"] + " " + child["new_blob"]
                + " M\t" + child["changed_path"] + "\n")
    if raw != expected:
        raise ValueError("child must contain only the exact approved test blob delta")
    diff = git(harness, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--abbrev=7",
               SOURCES["loom"], CHILD, "--", child["changed_path"])
    if sha(diff) != child["diff_sha256"]:
        raise ValueError("exact reviewed child diff mismatch")
    for commit in (SOURCES["loom"], CHILD):
        gpu = git(harness, "show", commit + ":" + GPU)
        if sha(gpu) != child["gpu_sha256"] or blob(gpu) != child["gpu_blob"]:
            raise ValueError("child GPU changed")
    return child


def validate_h5_delta(harness, actual):
    reviewed_h4 = "e62ff1c5fb1b21e39ce3b9c67b4867f9ca9a6f5a"
    if parents(harness, actual) != [reviewed_h4]:
        raise ValueError("H5 must be the sole direct child of exact reviewed H4")
    expected = {
        "scripts/loom-benchmark/build.sh": (
            "100755", "0bd9cee64af56544d146bfa7bbdd89c4a82e7020",
            "caec8417d08f104ba2e40a13b466fbb7b28dc7c3"),
        "scripts/test/android-pair-policy.test.py": (
            "100644", "f57ca3e7838cc0c26b56f3e1d88e6596af67489e",
            "e163819aec5175c97f908dcf13335e226f1fec42"),
        "scripts/loom-benchmark/android-pair-policy.py": (
            "100644", "1a23467942a1980359672594f37bf7db99469989",
            "964ac0cf55ac7fef50b5179eae46f1ed32ec2b70"),
    }
    raw = git(harness, "diff-tree", "--no-commit-id", "--raw", "--no-abbrev",
              "--no-renames", "-r", reviewed_h4, actual).decode("ascii").splitlines()
    seen = set()
    for line in raw:
        fields, path = line.split("\t")
        old_mode, new_mode, old_blob, new_blob, status = fields.split()
        if path not in expected or path in seen:
            raise ValueError("unexpected H5 delta path")
        mode, old, new = expected[path]
        if (old_mode != ":" + mode or new_mode != mode or status != "M"
                or old_blob != old or (new is not None and new_blob != new)):
            raise ValueError("H5 exact reviewed blob or mode mismatch")
        pin(new_blob)
        if new_blob == old_blob:
            raise ValueError("H5 delta must change reviewed path")
        seen.add(path)
    if seen != set(expected):
        raise ValueError("H5 must change exactly three reviewed paths")
    return reviewed_h4


def validate_h6_delta(harness, actual):
    reviewed_h5 = "42aee4964c97b281219a77e66307f69dce17cd4b"
    if parents(harness, actual) != [reviewed_h5]:
        raise ValueError("H6 must be the sole direct child of exact reviewed H5")
    expected = {
        "scripts/loom-benchmark/build.sh": (
            "100755", "caec8417d08f104ba2e40a13b466fbb7b28dc7c3",
            "f26cfd294c979b38a8eef4f7c4ed64f97040da6b"),
        "scripts/test/android-pair-policy.test.py": (
            "100644", "e163819aec5175c97f908dcf13335e226f1fec42",
            "a9925885fe32838ad2ea449ded984ec753ccb7a8"),
        "scripts/loom-benchmark/android-pair-policy.py": (
            "100644", "964ac0cf55ac7fef50b5179eae46f1ed32ec2b70", None),
    }
    raw = git(harness, "diff-tree", "--no-commit-id", "--raw", "--no-abbrev",
              "--no-renames", "-r", reviewed_h5, actual).decode("ascii").splitlines()
    seen = set()
    for line in raw:
        fields, path = line.split("\t")
        old_mode, new_mode, old_blob, new_blob, status = fields.split()
        if path not in expected or path in seen:
            raise ValueError("unexpected H6 delta path")
        mode, old, new = expected[path]
        if (old_mode != ":" + mode or new_mode != mode or status != "M"
                or old_blob != old or (new is not None and new_blob != new)):
            raise ValueError("H6 exact reviewed blob or mode mismatch")
        pin(new_blob)
        if new_blob == old_blob:
            raise ValueError("H6 delta must change reviewed path")
        seen.add(path)
    if seen != set(expected):
        raise ValueError("H6 must change exactly three reviewed paths")
    return reviewed_h5


def provenance(harness, expected_harness, policy_bytes, patch, child_bytes):
    policy = strict_json(policy_bytes)
    validate_policy(policy)
    pin(expected_harness)
    actual = git(harness, "rev-parse", "HEAD").decode().strip()
    if actual != expected_harness:
        raise ValueError("harness HEAD differs from external invocation H")
    reviewed_h5 = validate_h6_delta(harness, actual)
    reviewed_h4 = validate_h5_delta(harness, reviewed_h5)
    reviewed_h3 = "609ed578bab61aab20bdcdb7891dc9b47d7f6d62"
    helper_path = "scripts/loom-benchmark/android-pair-policy.py"
    reveal_path = "ExpoLyrics/scripts/check-rust-reveal-touch.cjs"
    if parents(harness, reviewed_h4) != [reviewed_h3]:
        raise ValueError("harness must be the sole direct child of reviewed H3")
    if parents(harness, reviewed_h3) != ["3f8557cb90f83f07717eaf802143165164f4f211"]:
        raise ValueError("reviewed H3 ordered parents changed")
    expected_helper = ("100644 blob 34b41d4b748bde7e4a793bcfbbcc648d9609c50f\t"
                       + helper_path + "\n").encode("ascii")
    if git(harness, "ls-tree", reviewed_h3, "--", helper_path) != expected_helper:
        raise ValueError("reviewed H3 helper entry changed")
    expected_reveal = ("100644 blob f887ec9e1ba47e310d6d55a180d4b6171ec76a9b\t"
                       + reveal_path + "\n").encode("ascii")
    if git(harness, "ls-tree", reviewed_h4, "--", reveal_path) != expected_reveal:
        raise ValueError("reviewed ABI12 reveal fixture entry changed")
    raw_delta = git(harness, "diff-tree", "--no-commit-id", "--raw", "--no-abbrev",
                    "--no-renames", "-r", reviewed_h3, reviewed_h4).decode("ascii").splitlines()
    entries = {}
    for line in raw_delta:
        fields, path = line.split("\t")
        old_mode, new_mode, old_blob, new_blob, status = fields.split()
        if (old_mode != ":100644" or new_mode != "100644" or status != "M"
                or path in entries):
            raise ValueError("invalid reviewed H4 delta entry")
        entries[path] = (old_blob, new_blob)
    if set(entries) != {reveal_path, helper_path}:
        raise ValueError("H4 must change exactly the reviewed fixture and helper")
    if entries[reveal_path] != ("51e119dad877ed67180ed3cd6b885ed37bf8b42c",
                                "f887ec9e1ba47e310d6d55a180d4b6171ec76a9b"):
        raise ValueError("reviewed reveal fixture delta changed")
    if entries[helper_path][0] != "34b41d4b748bde7e4a793bcfbbcc648d9609c50f":
        raise ValueError("reviewed helper base changed")
    reviewed_test = "scripts/test/ios-dev-ci.test.cjs"
    expected_entry = (
        "100644 blob b0765af6b6dc40354eeddf1d8f458bd8e37429d5\t"
        + reviewed_test + "\n"
    ).encode("ascii")
    if git(harness, "ls-tree", actual, "--", reviewed_test) != expected_entry:
        raise ValueError("reviewed H2 test entry changed")
    child = validate_child(harness, child_bytes, policy)
    git(harness, "merge-base", "--is-ancestor", CHILD, actual)
    changed = git(harness, "diff", "--name-only", SOURCES["loom"], actual).decode().splitlines()
    if not set(changed).issubset(APPROVED_PATHS):
        raise ValueError("unexpected final integrated tree delta")
    if git(harness, "show", actual + ":" + child["changed_path"]) != git(harness, "show", CHILD + ":" + child["changed_path"]):
        raise ValueError("integrated exact child test bytes changed")
    original = git(harness, "show", SOURCES["loom"] + ":" + GPU)
    result = git(harness, "show", actual + ":" + GPU)
    validate_result(original, result, patch, policy, "loom")
    return policy


def receipt(policy, policy_bytes, variant, expected_harness, helper_bytes):
    record = policy["variants"][variant]
    # Flat string-only receipt also has an exact key/value build-info encoding.
    return dict(schema_version="2", variant=variant, source_sha=record["source_sha"],
                source_parents=" ".join(record["parents"]), harness_sha=expected_harness,
                manifest_sha256=sha(policy_bytes), helper_sha256=sha(helper_bytes),
                child_commit=CHILD, child_attestation_sha256=policy["child_attestation_sha256"],
                canonical_patch_sha256=policy["patch_sha256"],
                android_block_sha256=policy["android_block_sha256"],
                original_blob=record["original_blob"], original_sha256=record["original_sha256"],
                result_blob=record["result_blob"], gpu_result_sha256=record["result_sha256"],
                preparation="injected")


def validate_receipts(actual_receipt, build, expected, source_sha, harness_sha):
    if (actual_receipt != expected or build.get("source_sha") != source_sha
            or build.get("harness_sha") != harness_sha):
        raise ValueError("APK/Metro original source or invocation H mismatch")
    apk_receipt = {key[len("android_pair_"):]: value for key, value in build.items()
                   if key.startswith("android_pair_")}
    if apk_receipt != expected:
        raise ValueError("APK/Metro exact provenance receipt mismatch")


def validate_checkout(root, head):
    # No skip-worktree or assume-unchanged entries may hide omitted attributes/files.
    entries = git(root, "ls-files", "-v", "-z").split(b"\0")
    if any(entry and not entry.startswith(b"H ") for entry in entries):
        raise ValueError("full tracked checkout required, sparse/assumed entries rejected")
    for entry in entries:
        if not entry:
            continue
        relative = entry[2:].decode("utf-8")
        if relative == ".gitattributes" or relative.endswith("/.gitattributes"):
            path = Path(root) / relative
            if path.is_symlink() or not path.is_file() or path.read_bytes() != git(root, "show", head + ":" + relative):
                raise ValueError("missing or changed tracked attributes")
    info = Path(git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/attributes").decode().strip())
    if info.is_symlink() or (info.exists() and info.read_bytes()):
        raise ValueError("unreviewed local attribute overrides")


def prepare(root, variant, policy, patch, scratch, expected_source):
    validate_policy(policy)
    if variant not in SOURCES:
        raise ValueError("invalid variant")
    record = policy["variants"][variant]
    root = Path(root).resolve()
    head = git(root, "rev-parse", "HEAD").decode().strip()
    if head != expected_source or head != record["source_sha"]:
        raise ValueError("unexpected original source HEAD")
    if git(root, "status", "--porcelain", "--untracked-files=all"):
        raise ValueError("fresh source checkout must be clean")
    validate_checkout(root, head)
    if parents(root, head) != record["parents"]:
        raise ValueError("complete ordered source parents mismatch")
    target = root / GPU
    if target.is_symlink() or not target.is_file():
        raise ValueError("gpu.rs must be a regular tracked file")
    original = target.read_bytes()
    if original != git(root, "show", head + ":" + GPU):
        raise ValueError("worktree GPU differs from actual original object")
    # Validate everything possible before staging or changing source bytes.
    offset, added = insertion(patch, original, policy)
    predicted = original[:offset] + added + original[offset:]
    validate_result(original, predicted, patch, policy, variant)
    staging = Path(tempfile.mkdtemp(prefix="android-pair-", dir=scratch))
    staged = staging / GPU
    staged.parent.mkdir(parents=True)
    staged.write_bytes(original)
    template = staging / "empty-git-template"
    template.mkdir()
    git(staging, "init", "-q", "--template=" + str(template))
    git(staging, "apply", "--check", "--whitespace=error-all", "-", data=patch)
    git(staging, "apply", "--whitespace=error-all", "-", data=patch)
    result = staged.read_bytes()
    validate_result(original, result, patch, policy, variant)
    target.write_bytes(result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "policy", "patch", "scratch", "evidence", "harness", "child"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--variant", required=True, choices=tuple(SOURCES))
    parser.add_argument("--expected-source", required=True)
    parser.add_argument("--expected-harness", required=True)
    args = parser.parse_args()
    if args.evidence.exists() or args.evidence.is_symlink():
        raise ValueError("refuse overwriting provenance evidence")
    policy_bytes = args.policy.read_bytes()
    patch = args.patch.read_bytes()
    child_bytes = args.child.read_bytes()
    policy = provenance(args.harness, args.expected_harness, policy_bytes, patch, child_bytes)
    # Bind the exact executed helper and data to the actual committed harness H.
    here = Path(__file__).resolve()
    for path in (here, args.policy, args.patch, args.child):
        if path.is_symlink():
            raise ValueError("provenance dependency must not be a symlink")
        relative = str(path.resolve().relative_to(args.harness.resolve()))
        if path.is_symlink() or path.read_bytes() != git(args.harness, "show", args.expected_harness + ":" + relative):
            raise ValueError("executed provenance dependency differs from committed H")
    args.scratch.mkdir(parents=True, exist_ok=True)
    prepare(args.source, args.variant, policy, patch, args.scratch, args.expected_source)
    result = receipt(policy, policy_bytes, args.variant, args.expected_harness, here.read_bytes())
    with args.evidence.open("x") as stream:
        json.dump(result, stream, indent=2)
        stream.write("\n")


if __name__ == "__main__":
    main()
