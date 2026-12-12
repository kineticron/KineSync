"""Exercise production pair orchestration with fake emulator/trial boundaries."""
import os
import importlib.util
import contextlib
from types import SimpleNamespace
from unittest.mock import MagicMock
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

def retained_root():
    value = os.environ.get("KINESYNC_TEST_RETAIN_ROOT")
    if not value:
        raise RuntimeError("KINESYNC_TEST_RETAIN_ROOT is required")
    root = Path(value)
    if not root.is_absolute():
        raise RuntimeError("KINESYNC_TEST_RETAIN_ROOT must be absolute")
    root.mkdir(parents=True, exist_ok=True)
    return root


RETAIN_ROOT = retained_root()

root = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("runner", root / "scripts/loom-benchmark/run.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class GateTests(unittest.TestCase):
    def test_each_failure_prevents_every_timed_trial(self):
        for failure in ("baseline", "loom"):
            calls = []
            def trial(directory, source, apk, variant, index, *, proof_only=False):
                calls.append((variant, proof_only))
                if variant == failure:
                    raise RuntimeError("injected external init failure")
            with patch.object(runner, "run_trial", trial), patch.object(runner, "text_shell", return_value="boot"), patch.object(runner, "frame_trace", side_effect=AssertionError("no trace before both gates")) as trace:
                with self.assertRaises(RuntimeError):
                    runner.run_pair(Path("/unused"), dict(baseline=Path("/b"), loom=Path("/l")), Path("/a"), "boot")
                self.assertTrue(all(proof_only for _, proof_only in calls))
                trace.assert_not_called()

    def test_both_gates_precede_trial_one(self):
        calls = []
        def trial(directory, source, apk, variant, index, *, proof_only=False):
            calls.append((variant, proof_only))
            if not proof_only:
                self.assertEqual(calls[:2], [("baseline", True), ("loom", True)])
        output = Path(tempfile.mkdtemp(prefix="pair-gate-fixture-", dir=RETAIN_ROOT))
        print("retained fixture", output)
        with patch.object(runner, "run_trial", trial), patch.object(runner, "text_shell", return_value="boot"):
            runner.run_pair(output, dict(baseline=Path("/b"), loom=Path("/l")), Path("/a"), "boot")
        self.assertEqual(len(calls), 8)

    def test_actual_proof_only_trial_never_enters_trace(self):
        output = Path(tempfile.mkdtemp(prefix="pair-real-gate-fixture-", dir=RETAIN_ROOT))
        print("retained fixture", output)
        apk = output / "fixture.apk"
        apk.write_bytes(b"external APK boundary fixture, not an APK")
        process = MagicMock()
        process.__enter__.return_value = process
        def capture(path, *args, **kwargs):
            path.write_text("")
        with contextlib.ExitStack() as stack:
            for name in ("shell", "adb", "launch"):
                stack.enter_context(patch.object(runner, name))
            stack.enter_context(patch.object(runner.time, "sleep"))
            stack.enter_context(patch.object(runner, "capture", capture))
            stack.enter_context(patch.object(runner, "metro", return_value=contextlib.nullcontext()))
            stack.enter_context(patch.object(runner, "screenshot", return_value={"boundary": "fake"}))
            stack.enter_context(patch.object(runner, "native_events", return_value=[]))
            stack.enter_context(patch.object(runner, "events", return_value=[]))
            stack.enter_context(patch.object(runner, "proof", return_value={"view": "fixture-view"}))
            stack.enter_context(patch.object(runner, "poll", side_effect=lambda fn, *a, **kw: fn()))
            stack.enter_context(patch.object(runner.subprocess, "Popen", return_value=process))
            stack.enter_context(patch.object(runner.subprocess, "run", return_value=SimpleNamespace(stdout=b"", returncode=1)))
            trace = stack.enter_context(patch.object(runner, "frame_trace", side_effect=AssertionError("trace during gate")))
            runner.run_trial(output / "gate", output, apk, "baseline", 0, proof_only=True)
            trace.assert_not_called()
        self.assertTrue((output / "gate/init-presentation-proof.json").exists())
        self.assertTrue((output / "gate/native-events.json").exists())

    def test_provenance_failure_prevents_any_device_action(self):
        output = Path(tempfile.mkdtemp(prefix="provenance-before-device-", dir=RETAIN_ROOT))
        print("retained fixture", output)
        for variant in ("baseline", "loom"):
            (output / variant).mkdir()
        arguments = ["run.py", "--build-harness", str(output), "--baseline", str(output / "baseline"),
                     "--loom", str(output / "loom"), "--apk-dir", str(output / "apks"),
                     "--output", str(output / "evidence")]
        with patch("sys.argv", arguments), patch.object(runner, "bootstrap_runtime"), patch.object(
                runner, "validate_pair_inputs", side_effect=RuntimeError("injected provenance failure")), patch.object(
                runner, "shell", side_effect=AssertionError("device action before provenance")) as device, patch.object(
                runner, "run_pair", side_effect=AssertionError("timing before provenance")) as trials:
            with self.assertRaisesRegex(RuntimeError, "injected provenance failure"):
                runner.main()
            device.assert_not_called()
            trials.assert_not_called()

    def test_metro_flag_fix(self):
        source = (root / "scripts/loom-benchmark/run.py").read_text()
        self.assertNotIn('str(PORT), "--offline"', source)
        self.assertIn('"EXPO_OFFLINE": "1"', source)
        self.assertIn('"--localhost"', source)


if __name__ == "__main__":
    unittest.main()
