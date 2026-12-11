"""Reviewed runtime transport only. Original H6 build receipts remain H6."""

import hashlib
import json
import os
from pathlib import Path
import types

BUILD_H = "71b5f3dbde2c4c8e81c8196563c0d7f316a47685"
PREFIX = "scripts/loom-benchmark/"
MANIFEST = PREFIX + "windows-runtime-transport.json"
FILES = (
    PREFIX + "run.py",
    PREFIX + "windows_process.py",
    PREFIX + "runtime_transport.py",
    MANIFEST,
    "scripts/test/loom-benchmark-windows.py",
    "scripts/test/loom-benchmark-windows.test.cjs",
)
BUILD_FILES = (
    PREFIX + "run.py",
    PREFIX + "android-pair-policy.py",
    PREFIX + "android-pair-policy.json",
    PREFIX + "android-pair-policy.patch",
    PREFIX + "android-pair-child.json",
    PREFIX + "retain-node-cleanup.cjs",
    PREFIX + "build.sh",
)


def strict_json(payload):
    def unique(items):
        result = {}
        for key, value in items:
            if key in result:
                raise RuntimeError("Duplicate transport manifest key")
            result[key] = value
        return result
    return json.loads(payload, object_pairs_hook=unique)


def blob_id(payload):
    return hashlib.sha1(b"blob " + str(len(payload)).encode() + b"\0" + payload).hexdigest()


def sha256(payload):
    return hashlib.sha256(payload).hexdigest()


class Transport:
    def __init__(self, root, runtime_h, authenticated, safe_path, git):
        self.root = root
        self.runtime_h = runtime_h
        self.safe_path = safe_path
        self.git = git
        self.build_root = None
        self.build_hashes = {}
        self.authenticated = authenticated
        manifest = strict_json(authenticated[MANIFEST])
        self.manifest = manifest
        if set(authenticated) != set(FILES):
            raise RuntimeError("Unexpected runtime dependency set")
        if set(manifest) != {"schema", "build_h", "files"} or manifest["schema"] != 1 or manifest["build_h"] != BUILD_H:
            raise RuntimeError("Unsupported transport schema or build H")
        if set(manifest["files"]) != set(FILES) - {MANIFEST}:
            raise RuntimeError("Unexpected manifest file set")
        parents = git(root, "show", "-s", "--format=%P", runtime_h).decode().strip().split()
        if parents != [BUILD_H]:
            raise RuntimeError("Runtime must have sole exact H6 parent")
        raw = git(root, "diff-tree", "--no-commit-id", "--raw", "--no-abbrev",
                  "--no-renames", "-r", BUILD_H, runtime_h).decode().splitlines()
        delta = {}
        for line in raw:
            fields, path = line.split("\t")
            if path in delta:
                raise RuntimeError("Duplicate runtime delta")
            delta[path] = fields.split()
        if set(delta) != set(FILES):
            raise RuntimeError("Unexpected runtime delta")
        for path in FILES:
            payload = authenticated[path]
            new_blob = blob_id(payload)
            old_mode = ":100644" if path == PREFIX + "run.py" else ":000000"
            old_blob = "58855b2055851a9020d4cda569cc7626fa952a7b" if path == PREFIX + "run.py" else "0" * 40
            status = "M" if path == PREFIX + "run.py" else "A"
            if delta[path] != [old_mode, "100644", old_blob, new_blob, status]:
                raise RuntimeError("Runtime raw delta mode/blob mismatch")
            if path != MANIFEST:
                if manifest["files"][path] != {"mode": "100644", "blob": new_blob, "sha256": sha256(payload)}:
                    raise RuntimeError("Runtime manifest dependency hash mismatch")

    def runtime_dependency(self, relative):
        if relative not in FILES:
            raise RuntimeError("Unlisted runtime dependency")
        path = self.safe_path(self.root / relative)
        payload = path.read_bytes()
        if payload != self.authenticated[relative] or payload != self.git(
                self.root, "show", self.runtime_h + ":" + relative):
            raise RuntimeError("Runtime dependency changed since authentication")
        return path, payload

    def bind_build(self, root):
        if os.environ.get("KINESYNC_EXPECTED_HARNESS_SHA", "") != BUILD_H:
            raise RuntimeError("External original build H must remain H6")
        self.build_root = self.safe_path(root)
        if self.git(self.build_root, "rev-parse", "HEAD").decode().strip() != BUILD_H:
            raise RuntimeError("Frozen build checkout is not H6")
        for relative in BUILD_FILES:
            self.build_dependency(relative)
        # Authenticated H6 code validates its original ancestry and envelope.
        pair = self.load_build_policy()
        pair.provenance(
            self.build_root, BUILD_H,
            self.build_dependency(PREFIX + "android-pair-policy.json").read_bytes(),
            self.build_dependency(PREFIX + "android-pair-policy.patch").read_bytes(),
            self.build_dependency(PREFIX + "android-pair-child.json").read_bytes(),
        )

    def build_dependency(self, relative):
        if self.build_root is None or relative not in BUILD_FILES:
            raise RuntimeError("Unbound or unlisted frozen build dependency")
        self.safe_path(self.build_root)
        path = self.safe_path(self.build_root / relative)
        entry = self.git(self.build_root, "ls-tree", BUILD_H, "--", relative).decode()
        expected_mode = "100755" if relative == PREFIX + "build.sh" else "100644"
        if not entry.startswith(expected_mode + " blob ") or entry.split("\t", 1)[-1].strip() != relative:
            raise RuntimeError("Frozen dependency mode mismatch")
        payload = path.read_bytes()
        if payload != self.git(self.build_root, "show", BUILD_H + ":" + relative):
            raise RuntimeError("Frozen build dependency differs from H6")
        self.build_hashes[relative] = sha256(payload)
        return path

    def load_build_policy(self):
        path = self.build_dependency(PREFIX + "android-pair-policy.py")
        return self.execute_module(path, path.read_bytes(), "authenticated_h6_policy")

    def load_windows(self):
        path, payload = self.runtime_dependency(PREFIX + "windows_process.py")
        return self.execute_module(path, payload, "authenticated_windows_process")

    @staticmethod
    def execute_module(path, payload, name):
        module = types.ModuleType(name)
        module.__file__ = str(path)
        exec(compile(payload, str(path), "exec"), module.__dict__)
        return module

    def write_attestation(self, output):
        # This records input identity, never a successful native build or recovered exit.
        records = {variant: strict_json((output / f"{variant}-validated-input.json").read_bytes())
                   for variant in ("baseline", "loom")}
        report = {
            "schema": 1, "build_h": BUILD_H, "runtime_h": self.runtime_h,
            "runtime_manifest_sha256": sha256(self.authenticated[MANIFEST]),
            "runtime_dependencies": self.manifest["files"],
            "frozen_build_dependencies": self.build_hashes,
            "variants": records,
            "same_runtime_transport_both_variants": True,
            "build_success_proven": False, "build_exit_status_recovered": False,
            "performance_claim": False,
        }
        (output / "runtime-transport-attestation.json").write_text(json.dumps(report, indent=2) + "\n")
