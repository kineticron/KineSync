"""No emulator, SDK install, existing file deletion or external process termination."""

import ast
import contextlib
import ctypes
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1] / "loom-benchmark"


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load("run")
jobs = load("windows_process")
transport = load("runtime_transport")


class RoutingTests(unittest.TestCase):
    def test_explicit_serial_on_every_command_builder(self):
        with patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "SERIAL", "emulator-5792"), patch.object(runner, "sdk_binary", return_value="adb.exe"):
            for args in (("install", "pair.apk"), ("uninstall", runner.APP), ("logcat", "-c"),
                         ("shell", "pidof", runner.APP), ("reverse", "tcp:5793", "tcp:5793"),
                         ("exec-out", "screencap", "-p"), ("emu", "avd", "name")):
                self.assertEqual(runner.adb_args(*args), ["adb.exe", "-s", "emulator-5792", *args])

    def test_missing_or_tcp_serial_fails_before_resolving_or_running_adb(self):
        for serial in (None, "", "127.0.0.1:5556", "device-serial", "emulator-5792 extra"):
            with self.subTest(serial=serial), patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "SERIAL", serial), patch.object(runner, "sdk_binary") as resolver:
                with self.assertRaises(RuntimeError):
                    runner.adb_args("uninstall", runner.APP)
                resolver.assert_not_called()

    def test_direct_adb_subprocesses_share_explicit_serial_builder(self):
        tree = ast.parse((ROOT / "run.py").read_text())
        direct = []
        for call in ast.walk(tree):
            if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                continue
            if not isinstance(call.func.value, ast.Name) or call.func.value.id != "subprocess":
                continue
            if call.func.attr not in ("run", "Popen") or not call.args:
                continue
            first = call.args[0]
            if isinstance(first, ast.List):
                literals = [n.value for n in first.elts if isinstance(n, ast.Constant)]
                self.assertNotIn("adb", literals)
                self.assertNotIn("adb.exe", literals)
            if isinstance(first, ast.Call) and isinstance(first.func, ast.Name) and first.func.id == "adb_args":
                direct.append(first)
        self.assertEqual(len(direct), 5)

    def test_windows_sdk_executables_and_root_fallback_with_spaces(self):
        directory = Path(tempfile.mkdtemp(prefix="loom-sdk-no-cleanup-"))
        for root in (directory / "home sdk", directory / "other sdk"):
            for name, folder in (("adb.exe", "platform-tools"), ("emulator.exe", "emulator")):
                path = root / folder / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"fixture only, never executed")
        with patch.object(runner, "IS_WINDOWS", True), patch.object(runner.os, "access", return_value=True), patch.dict(os.environ, {
            "ANDROID_HOME": str(directory / "missing"),
            "ANDROID_SDK_ROOT": str(directory / "other sdk"),
        }):
            self.assertEqual(Path(runner.sdk_binary("emulator", "emulator")).name, "emulator.exe")
            self.assertEqual(Path(runner.sdk_binary("platform-tools", "adb")).name, "adb.exe")

    def test_target_mismatch_uses_read_only_checks_only(self):
        calls = []
        def adb(*args, **kwargs):
            calls.append(args)
            return SimpleNamespace(stdout="device\n" if args == ("get-state",) else "Pixel_9\nOK\n")
        with patch.object(runner, "adb", side_effect=adb):
            with self.assertRaisesRegex(RuntimeError, "Wrong AVD"):
                runner.verify_target("kinesync-bench-test")
        self.assertEqual(calls, [("get-state",), ("emu", "avd", "name")])

    def test_expected_dedicated_target_accepts_matching_name(self):
        with patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "adb", side_effect=[
            SimpleNamespace(stdout="device\n"), SimpleNamespace(stdout="kinesync-bench-5792\nOK\n"),
        ]):
            self.assertEqual(runner.verify_target("kinesync-bench-5792"), "kinesync-bench-5792")

    def test_cli_refuses_missing_windows_avd_before_adb(self):
        argv = ["run.py", "--build-harness", "build-harness", "--baseline", "b", "--loom", "l", "--apk-dir", "a", "--output", "o", "--serial", "emulator-5792"]
        with patch.object(sys, "argv", argv), patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "adb") as adb, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as error:
                runner.main()
            self.assertEqual(error.exception.code, 2)
            adb.assert_not_called()

    def test_cli_refuses_existing_windows_output_before_adb(self):
        existing = tempfile.mkdtemp(prefix="loom-existing-evidence-no-cleanup-")
        argv = ["run.py", "--build-harness", "build-harness", "--baseline", "b", "--loom", "l", "--apk-dir", "a", "--output", existing,
                "--serial", "emulator-5792", "--expected-avd", "kinesync-bench-test"]
        with patch.object(sys, "argv", argv), patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "adb") as adb, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as error:
                runner.main()
            self.assertEqual(error.exception.code, 2)
            adb.assert_not_called()

    def test_busy_metro_port_rejected_without_start_or_stop(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            with patch.object(runner, "PORT", listener.getsockname()[1]), patch.object(runner.subprocess, "Popen") as spawn:
                with self.assertRaises(OSError):
                    runner.check_metro_port()
                spawn.assert_not_called()

    def test_metro_uses_loopback_with_offline_environment_not_conflicting_flags(self):
        directory = Path(tempfile.mkdtemp(prefix="loom-metro-args-no-cleanup-"))
        with patch.object(runner, "TRANSPORT", MagicMock()), patch.object(runner, "check_metro_port"), patch.object(runner.shutil, "which", return_value="node.exe"), patch.object(runner, "metro_process") as spawn, patch.object(runner, "poll"):
            with runner.metro(directory, "baseline", directory / "metro.log"):
                pass
        args = spawn.call_args.args[0]
        self.assertIn("--localhost", args)
        self.assertNotIn("--offline", args)
        self.assertEqual(spawn.call_args.kwargs["env"]["EXPO_OFFLINE"], "1")
        self.assertEqual(spawn.call_args.kwargs["env"]["KINESYNC_RENDERER"], "fabric")


class OwnershipTests(unittest.TestCase):
    def test_assignment_precedes_payload_handshake_and_private_job_always_closes(self):
        sequence = []
        process = MagicMock()
        process.stdin.closed = True
        process.stdin.write.side_effect = lambda token: sequence.append(("handshake", token))
        job = MagicMock()
        job.assign.side_effect = lambda p: sequence.append(("assign", p))
        job.close.side_effect = lambda: sequence.append(("close",))
        with patch.object(jobs, "OwnedJob", return_value=job), patch.object(jobs.subprocess, "Popen", return_value=process) as spawn:
            with jobs.contained_process([sys.executable, "-c", "pass"], stdout=subprocess.PIPE):
                sequence.append(("running",))
        self.assertEqual([step[0] for step in sequence], ["assign", "handshake", "running", "close"])
        args = spawn.call_args
        self.assertEqual(args.args[0][1:4], ["-I", "-S", "-c"])
        self.assertIs(args.kwargs["close_fds"], True)
        self.assertEqual(args.kwargs["stdin"], subprocess.PIPE)
        process.terminate.assert_not_called()
        process.wait.assert_called_once_with(timeout=15)

    def test_assignment_failure_never_opens_gate_and_stops_only_new_wrapper(self):
        process = MagicMock()
        process.stdin.closed = False
        process.poll.return_value = None
        job = MagicMock()
        job.assign.side_effect = OSError("assignment denied")
        with patch.object(jobs, "OwnedJob", return_value=job), patch.object(jobs.subprocess, "Popen", return_value=process):
            with self.assertRaisesRegex(OSError, "assignment denied"):
                with jobs.contained_process([sys.executable, "-c", "pass"]):
                    self.fail("must never yield without containment")
        process.stdin.write.assert_not_called()
        process.terminate.assert_called_once()
        job.close.assert_called_once()

    def test_payload_failure_still_closes_job_even_when_root_already_exited(self):
        process = MagicMock()
        process.stdin.closed = True
        process.poll.return_value = 0
        job = MagicMock()
        with patch.object(jobs, "OwnedJob", return_value=job), patch.object(jobs.subprocess, "Popen", return_value=process):
            with self.assertRaisesRegex(RuntimeError, "payload"):
                with jobs.contained_process([sys.executable, "-c", "pass"]):
                    raise RuntimeError("payload")
        job.close.assert_called_once()
        process.terminate.assert_not_called()

    def test_relative_payload_is_rejected_before_job_creation(self):
        with patch.object(jobs, "OwnedJob") as job:
            with self.assertRaises(ValueError):
                with jobs.contained_process(["node", "cli"]):
                    pass
            job.assert_not_called()

    @unittest.skipUnless(os.name == "nt" and os.environ.get("KINESYNC_RUN_WINDOWS_KERNEL_TESTS") == "1", "opt-in real Windows kernel test, not part of mocks")
    def test_windows_wrapper_tracks_payload_lifetime_and_exit_status(self):
        code = "import time; print('ready',flush=True); time.sleep(90)"
        with jobs.contained_process([sys.executable, "-I", "-S", "-c", code],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            self.assertEqual(process.stdout.readline().strip(), b"ready")
            self.assertIsNone(process.poll(), "wrapper must remain alive while payload runs")
        with jobs.contained_process([sys.executable, "-I", "-S", "-c", "raise SystemExit(7)"],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            self.assertEqual(process.wait(timeout=15), 7)

    @unittest.skipUnless(os.name == "nt" and os.environ.get("KINESYNC_RUN_WINDOWS_KERNEL_TESTS") == "1", "opt-in real Windows kernel test, not part of mocks")
    def test_windows_real_descendants_reaped_and_unrelated_owned_sentinel_survives(self):
        from ctypes import wintypes
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        api.OpenProcess.restype = wintypes.HANDLE
        api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        api.WaitForSingleObject.restype = wintypes.DWORD
        api.CloseHandle.argtypes = [wintypes.HANDLE]
        api.CloseHandle.restype = wintypes.BOOL
        sentinel = subprocess.Popen([sys.executable, "-I", "-S", "-c", "import time;time.sleep(90)"])
        child_handle = None
        try:
            # The payload exits immediately, leaving its sleeping child inside our job.
            code = "import subprocess,sys; p=subprocess.Popen([sys.executable,'-I','-S','-c','import time;time.sleep(90)']); print(p.pid,flush=True)"
            with jobs.contained_process([sys.executable, "-I", "-S", "-c", code],
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
                child_pid = int(process.stdout.readline().decode().strip())
                child_handle = api.OpenProcess(0x100000, False, child_pid)  # SYNCHRONIZE only.
                self.assertTrue(child_handle)
                process.wait(timeout=15)
                self.assertEqual(api.WaitForSingleObject(child_handle, 0), 0x102)  # WAIT_TIMEOUT, child live.
            self.assertEqual(api.WaitForSingleObject(child_handle, 10000), 0)  # Child terminated.
            self.assertIsNone(sentinel.poll())
        finally:
            if child_handle:
                api.CloseHandle(child_handle)
            if sentinel.poll() is None:
                sentinel.terminate()
            sentinel.wait(timeout=15)



class TransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = cls.fixture(runtime=True)
        cls.build = cls.fixture(runtime=False)

    @staticmethod
    def git(root, *args):
        return runner.transport_git(root, *args)

    @classmethod
    def fixture(cls, runtime, extra=None):
        directory = Path(tempfile.mkdtemp(prefix="loom-h7-fixture-retained-"))
        repo = ROOT.parents[1]
        subprocess.run(["git", "clone", "--shared", "--no-checkout", "-q", str(repo), str(directory)],
                       check=True, capture_output=True)
        cls.git(directory, "update-ref", "--no-deref", "HEAD", transport.BUILD_H)
        cls.git(directory, "read-tree", transport.BUILD_H)
        for relative in transport.BUILD_FILES:
            destination = directory / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(cls.git(repo, "show", transport.BUILD_H + ":" + relative))
            destination.chmod(0o755 if relative.endswith("build.sh") else 0o644)
        if runtime:
            for relative in transport.FILES:
                destination = directory / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                # The release-pair CLI and this fixture are outside the historical manifest.
                if relative in ("scripts/loom-benchmark/run.py", "scripts/test/loom-benchmark-windows.py"):
                    frozen = "6fb02b469b63dc58f54b312371b7477cca085092"
                    destination.write_bytes(cls.git(repo, "show", frozen + ":" + relative))
                else:
                    destination.write_bytes((repo / relative).read_bytes())
                destination.chmod(0o644)
            if extra:
                extra(directory)
            cls.git(directory, "add", "--", *transport.FILES)
            cls.git(directory, "-c", "user.name=Kineticron", "-c",
                    "user.email=kineticrondev@gmail.com", "commit", "-q", "--no-verify", "-m", "Private runtime verification fixture")
        return directory

    def bootstrap(self, root=None, pin=None):
        root = root or self.runtime
        pin = pin or self.git(root, "rev-parse", "HEAD").decode().strip()
        with patch.object(runner, "__file__", str(root / "scripts/loom-benchmark/run.py")), patch.dict(
                os.environ, {"KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA": pin}):
            return runner.bootstrap_runtime()

    def test_production_runtime_and_frozen_h6_envelope(self):
        context = self.bootstrap()
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": transport.BUILD_H}):
            context.bind_build(self.build)
        self.assertEqual(context.build_root, self.build)
        self.assertEqual(context.load_windows().GATE, jobs.GATE)
        self.assertIn("scripts/loom-benchmark/retain-node-cleanup.cjs", context.build_hashes)

    def test_external_runtime_pin_required_and_exact(self):
        for pin in ("", "0" * 40, transport.BUILD_H):
            with self.subTest(pin=pin), self.assertRaises(RuntimeError):
                self.bootstrap(pin=pin if pin else "invalid")

    def test_modified_verifier_helper_manifest_and_runner_rejected_before_import(self):
        for relative in ("scripts/loom-benchmark/runtime_transport.py",
                         "scripts/loom-benchmark/windows_process.py",
                         "scripts/loom-benchmark/windows-runtime-transport.json",
                         "scripts/loom-benchmark/run.py"):
            root = self.fixture(runtime=True)
            path = root / relative
            path.write_bytes(path.read_bytes() + b"\nraise RuntimeError('UNAUTHENTICATED_EXECUTION')\n")
            with self.subTest(relative=relative), self.assertRaisesRegex(RuntimeError, "differs from external H"):
                self.bootstrap(root)

    def test_unexpected_any_delta_rejected(self):
        def extra(root):
            (root / "unexpected.txt").write_text("not approved")
            self.git(root, "add", "unexpected.txt")
        root = self.fixture(runtime=True, extra=extra)
        with self.assertRaisesRegex(RuntimeError, "Unexpected runtime delta"):
            self.bootstrap(root)

    def test_wrong_parent_rejected(self):
        root = self.fixture(runtime=True)
        self.git(root, "-c", "user.name=Kineticron", "-c", "user.email=kineticrondev@gmail.com",
                 "commit", "--allow-empty", "--no-verify", "-qm", "Unapproved second runtime child")
        with self.assertRaisesRegex(RuntimeError, "sole exact H6 parent"):
            self.bootstrap(root)

    def test_committed_wrong_mode_rejected(self):
        root = self.fixture(runtime=True)
        self.git(root, "update-index", "--chmod=+x", "scripts/loom-benchmark/windows_process.py")
        self.git(root, "-c", "user.name=Kineticron", "-c", "user.email=kineticrondev@gmail.com",
                 "commit", "--amend", "--no-verify", "-qm", "Wrong mode fixture")
        with self.assertRaisesRegex(RuntimeError, "mode mismatch"):
            self.bootstrap(root)

    def test_committed_manifest_hash_mismatch_rejected(self):
        def alter(root):
            path = root / transport.MANIFEST
            data = json.loads(path.read_text())
            data["files"]["scripts/loom-benchmark/run.py"]["sha256"] = "0" * 64
            path.write_text(json.dumps(data))
        root = self.fixture(runtime=True, extra=alter)
        with self.assertRaisesRegex(RuntimeError, "hash mismatch"):
            self.bootstrap(root)

    def test_runtime_dependency_leaf_and_ancestor_redirects_rejected(self):
        # Retain fixtures, including their redirects, without unlinking anything.
        for ancestor in (False, True):
            root = Path(tempfile.mkdtemp(prefix="loom-h7-redirect-retained-"))
            destination = root / "redirect"
            destination.symlink_to(self.runtime if ancestor else self.runtime / "scripts/loom-benchmark/run.py",
                                   target_is_directory=ancestor)
            target = destination / "scripts/loom-benchmark/run.py" if ancestor else destination
            with self.subTest(ancestor=ancestor), self.assertRaisesRegex(RuntimeError, "Redirected"):
                runner.safe_dependency(target)

    def test_frozen_h6_pin_head_helper_and_hook_rejections(self):
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": "0" * 40}):
            with self.assertRaisesRegex(RuntimeError, "remain H6"):
                self.bootstrap().bind_build(self.build)
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": transport.BUILD_H}):
            with self.assertRaisesRegex(RuntimeError, "not H6"):
                self.bootstrap().bind_build(self.runtime)
            for relative in ("scripts/loom-benchmark/android-pair-policy.py",
                             "scripts/loom-benchmark/retain-node-cleanup.cjs"):
                root = self.fixture(runtime=False)
                path = root / relative
                path.write_bytes(path.read_bytes() + b"\nINVALID_BEFORE_EXEC\n")
                with self.subTest(relative=relative), self.assertRaisesRegex(RuntimeError, "differs from H6"):
                    self.bootstrap().bind_build(root)

    def test_missing_pair_fails_before_native_device_boundary(self):
        context = self.bootstrap()
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": transport.BUILD_H}):
            context.bind_build(self.build)
            # No pair APKs/receipts/source identities are fabricated.
            empty = Path(tempfile.mkdtemp(prefix="loom-h7-missing-pair-retained-"))
            with patch.object(runner, "TRANSPORT", context), patch.object(runner, "adb") as adb:
                with self.assertRaises((FileNotFoundError, ValueError, subprocess.CalledProcessError)):
                    runner.validate_pair_inputs(empty, {"baseline": empty, "loom": empty}, empty)
                adb.assert_not_called()

    def test_cli_provenance_failure_precedes_native_device_actions(self):
        output = Path(tempfile.mkdtemp(prefix="loom-h7-cli-retained-")) / "new-output"
        argv = ["run.py", "--baseline", "b", "--loom", "l", "--apk-dir", "a",
                "--output", str(output), "--build-harness", str(self.build),
                "--serial", "emulator-5792", "--expected-avd", "kinesync-bench-test"]
        with patch.object(sys, "argv", argv), patch.object(runner, "IS_WINDOWS", True), patch.object(
                runner, "bootstrap_runtime", side_effect=RuntimeError("bad transport")), patch.object(runner, "adb") as adb:
            with self.assertRaisesRegex(RuntimeError, "bad transport"):
                runner.main()
            adb.assert_not_called()
            self.assertFalse(output.exists())


    @classmethod
    def pair_fixture(cls, context):
        pair = context.load_build_policy()
        policy_bytes = context.build_dependency(transport.PREFIX + "android-pair-policy.json").read_bytes()
        policy = pair.strict_json(policy_bytes)
        patch_bytes = context.build_dependency(transport.PREFIX + "android-pair-policy.patch").read_bytes()
        helper = context.build_dependency(transport.PREFIX + "android-pair-policy.py").read_bytes()
        root = Path(tempfile.mkdtemp(prefix="loom-h7-pair-input-fixture-retained-"))
        sources = {}
        for variant in ("baseline", "loom"):
            source = root / (variant + "-source")
            subprocess.run(["git", "clone", "--shared", "--no-checkout", "-q", str(ROOT.parents[1]), str(source)],
                           check=True, capture_output=True)
            cls.git(source, "-c", "core.autocrlf=false", "checkout", "--detach", "-q",
                    policy["variants"][variant]["source_sha"])
            # Exercise the actual frozen policy preparation, not a provenance mock.
            scratch = root / (variant + "-scratch")
            scratch.mkdir()
            pair.prepare(source, variant, policy, patch_bytes, scratch, policy["variants"][variant]["source_sha"])
            receipt = pair.receipt(policy, policy_bytes, variant, transport.BUILD_H, helper)
            metro = root / (variant + "-metro")
            metro.mkdir()
            (metro / "android-pair-policy.json").write_text(json.dumps(receipt))
            build = {"source_sha": receipt["source_sha"], "harness_sha": transport.BUILD_H}
            build.update({"android_pair_" + key: value for key, value in receipt.items()})
            (root / (variant + "-build-info.txt")).write_text("".join(key + "=" + value + "\n" for key, value in build.items()))
            apk_dir = root / "apks" / variant
            apk_dir.mkdir(parents=True)
            # Deliberately not an APK. Runtime hashing is not a native build success gate.
            (apk_dir / (variant + ".apk")).write_bytes(("NOT AN APK, " + variant + " input-hashing test boundary").encode())
            sources[variant] = source
        return root, sources, pair

    def test_production_pair_validation_tampering_and_honest_attestation(self):
        context = self.bootstrap()
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": transport.BUILD_H}):
            context.bind_build(self.build)
            root, sources, pair = self.pair_fixture(context)
            receipts = {str(path.relative_to(root)): path.read_bytes() for path in (
                root / "baseline-metro/android-pair-policy.json", root / "loom-metro/android-pair-policy.json",
                root / "baseline-build-info.txt", root / "loom-build-info.txt")}
            output = root / "positive-output"
            output.mkdir()
            with patch.object(runner, "TRANSPORT", context), patch.object(runner, "adb") as adb:
                runner.validate_pair_inputs(output, sources, root / "apks", build_output=root)
                context.write_attestation(output)
                adb.assert_not_called()
            attestation = json.loads((output / "runtime-transport-attestation.json").read_text())
            self.assertEqual(attestation["build_h"], transport.BUILD_H)
            self.assertEqual(attestation["runtime_h"], context.runtime_h)
            self.assertFalse(attestation["build_success_proven"])
            self.assertFalse(attestation["build_exit_status_recovered"])
            for relative, before in receipts.items():
                self.assertEqual((root / relative).read_bytes(), before)
            for relative in receipts:
                path = root / relative
                before = path.read_bytes()
                path.write_bytes(before + (b"\nsource_sha=wrong\n" if relative.endswith(".txt") else b"tampered"))
                try:
                    with self.subTest(receipt=relative), patch.object(runner, "TRANSPORT", context), patch.object(runner, "adb") as adb:
                        with self.assertRaises((ValueError, RuntimeError)):
                            runner.validate_pair_inputs(output, sources, root / "apks", build_output=root)
                        adb.assert_not_called()
                finally:
                    path.write_bytes(before)
            gpu = sources["baseline"] / pair.GPU
            before = gpu.read_bytes()
            gpu.write_bytes(before + b"\n// unreviewed overlay\n")
            try:
                with patch.object(runner, "TRANSPORT", context), self.assertRaises(ValueError):
                    runner.validate_pair_inputs(output, sources, root / "apks", build_output=root)
            finally:
                gpu.write_bytes(before)
            with patch.object(runner, "TRANSPORT", context), self.assertRaisesRegex(RuntimeError, "source identity mismatch"):
                runner.validate_pair_inputs(output, {"baseline": self.build, "loom": sources["loom"]},
                                            root / "apks", build_output=root)


    def test_runtime_and_frozen_ancestor_redirects_production_boundaries(self):
        alias_root = Path(tempfile.mkdtemp(prefix="loom-h7-alias-retained-"))
        runtime_alias = alias_root / "runtime"
        runtime_alias.symlink_to(self.runtime, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, "Redirected"):
            self.bootstrap(runtime_alias)
        build_alias = alias_root / "build"
        build_alias.symlink_to(self.build, target_is_directory=True)
        with patch.dict(os.environ, {"KINESYNC_EXPECTED_HARNESS_SHA": transport.BUILD_H}):
            with self.assertRaisesRegex(RuntimeError, "Redirected"):
                self.bootstrap().bind_build(build_alias)

    def test_windows_reparse_attribute_rejected_without_following(self):
        path = self.runtime
        original = Path.lstat
        def lstat(component, *args, **kwargs):
            if component == path:
                return SimpleNamespace(st_mode=runner.stat.S_IFDIR, st_file_attributes=0x400)
            return original(component, *args, **kwargs)
        with patch.object(Path, "lstat", lstat):
            with self.assertRaisesRegex(RuntimeError, "Redirected"):
                runner.safe_dependency(path)


class PreservedGatesTests(unittest.TestCase):
    def test_either_warmup_failure_prevents_all_timed_trials(self):
        for failed in ("baseline", "loom"):
            calls = []
            def trial(directory, source, apk, variant, index, *, proof_only=False):
                calls.append((variant, index, proof_only))
                if variant == failed:
                    raise RuntimeError("warmup failed")
            output = Path(tempfile.mkdtemp(prefix="loom-h7-pair-gate-retained-"))
            with patch.object(runner, "run_trial", side_effect=trial), patch.object(
                    runner, "text_shell", return_value="boot"):
                with self.assertRaisesRegex(RuntimeError, "warmup failed"):
                    runner.run_pair(output, {"baseline": output, "loom": output}, output, "boot")
            self.assertTrue(all(proof_only and index == 0 for _, index, proof_only in calls))
            self.assertFalse((output / "pair-init-gate.json").exists())

    def test_bilateral_gate_then_original_trial_order_and_boot_guard(self):
        calls = []
        output = Path(tempfile.mkdtemp(prefix="loom-h7-order-retained-"))
        with patch.object(runner, "run_trial", side_effect=lambda *a, **kw: calls.append((a[3], a[4], kw))), patch.object(
                runner, "text_shell", return_value="boot"):
            runner.run_pair(output, {"baseline": output, "loom": output}, output, "boot")
        self.assertEqual(calls[:2], [("baseline", 0, {"proof_only": True}), ("loom", 0, {"proof_only": True})])
        self.assertEqual([variant for variant, _, _ in calls[2:]], list(runner.ORDER))
        with patch.object(runner, "run_trial") as trial, patch.object(runner, "text_shell", return_value="other-boot"):
            with self.assertRaisesRegex(RuntimeError, "emulator changed"):
                runner.run_pair(output, {}, output, "boot")
            trial.assert_not_called()

    def test_linux_process_group_lifecycle_is_preserved(self):
        process = MagicMock()
        process.poll.return_value = None
        process.__enter__.return_value = process
        with patch.object(runner, "IS_WINDOWS", False), patch.object(runner.subprocess, "Popen", return_value=process) as spawn, patch.object(
                runner.os, "killpg") as killpg:
            with runner.metro_process(["node", "cli"], cwd="/fixture"):
                pass
        spawn.assert_called_once_with(["node", "cli"], start_new_session=True, cwd="/fixture")
        killpg.assert_called_once_with(process.pid, runner.signal.SIGTERM)
        process.wait.assert_called_once_with(timeout=10)

    def test_linux_adb_and_emulator_resolution_preserved(self):
        with patch.object(runner, "IS_WINDOWS", False), patch.object(runner, "SERIAL", "ignored"):
            self.assertEqual(runner.adb_args("logcat"), ["adb", "logcat"])

    def test_windows_metro_preserves_both_variant_private_environments(self):
        source = Path(tempfile.mkdtemp(prefix="loom-h7-env-retained-"))
        context = MagicMock()
        hook = source / "retained hook.cjs"
        context.build_dependency.return_value = hook
        for variant in ("baseline", "loom"):
            with patch.object(runner, "IS_WINDOWS", True), patch.object(runner, "TRANSPORT", context), patch.object(
                    runner, "check_metro_port"), patch.object(runner.shutil, "which", return_value=str(source / "node.exe")), patch.object(
                    runner, "metro_process") as spawn, patch.object(runner, "poll"):
                with runner.metro(source, variant, source / (variant + ".log")):
                    pass
            env = spawn.call_args.kwargs["env"]
            self.assertEqual(env["KINESYNC_PRIVATE_ROOT"], str(source))
            self.assertEqual(env["KINESYNC_RENDERER"], "loom" if variant == "loom" else "fabric")
            self.assertEqual(env["NODE_OPTIONS"], "--require=" + json.dumps(str(hook)))
            for name in ("HOME", "TMPDIR", "TMP", "TEMP", "npm_config_cache"):
                self.assertTrue(env[name].startswith(str(source / ".benchmark-private")))


    def test_native_rendering_perfetto_screenshot_and_pair_logic_exact_h6(self):
        original = ast.parse(runner.transport_git(ROOT.parents[1], "show", transport.BUILD_H + ":scripts/loom-benchmark/run.py"))
        actual = ast.parse((ROOT / "run.py").read_text())
        class NormalizeAdb(ast.NodeTransformer):
            def visit_Call(self, node):
                node = self.generic_visit(node)
                if isinstance(node.func, ast.Name) and node.func.id == "adb_args":
                    return ast.List(elts=[ast.Constant(value="adb"), *node.args], ctx=ast.Load())
                return node
        original_functions = {node.name: node for node in original.body if isinstance(node, ast.FunctionDef)}
        actual_functions = {node.name: node for node in actual.body if isinstance(node, ast.FunctionDef)}
        for name in ("events", "proof", "native_events", "screenshot", "check_screenshot",
                     "frame_trace", "run_trial", "run_pair", "launch", "lab_url", "device_boottime_ns"):
            with self.subTest(function=name):
                self.assertEqual(ast.dump(original_functions[name]),
                                 ast.dump(NormalizeAdb().visit(actual_functions[name])))


if __name__ == "__main__":
    unittest.main(verbosity=2)
