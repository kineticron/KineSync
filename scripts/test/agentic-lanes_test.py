"""Local fixtures only. Never starts a player, installs an APK or uses a GPU."""
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agentic-lanes"))
import android
import evidence
import rtx
import simbox


def png(width=2, height=1):
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(bytes((1 + 4 * width) * height))) + chunk(b"IEND", b""))


def stats(start):
    return f"""** Graphics info for pid 42 [{android.PACKAGE}] **
---PROFILEDATA---
Flags,IntendedVsync,Other,FrameCompleted,
0,{start},0,{start+10},
1,110,0,130,
0,140,0,9223372036854775807,
0,150,0,130,
---PROFILEDATA---
"""


class Fixture(unittest.TestCase):
    def setUp(self):
        parent = Path(os.environ.get("AGENTIC_LANES_TEST_ROOT",
                                     "/home/kit/files/agentic-lanes-test-fixtures"))
        repo = Path(__file__).resolve().parents[2]
        if not parent.is_absolute() or parent.resolve().is_relative_to(repo):
            raise ValueError("fixture parent must be explicit and outside the checkout")
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if (parent / ".git").exists() or any((p / ".git").exists() for p in parent.parents):
            raise ValueError("fixture parent must be outside every Git worktree")
        self.root = Path(tempfile.mkdtemp(prefix="lane proof ", dir=parent))
        self.out = self.root / "new run"

    def file(self, name, data=b"fixture"):
        path = self.root / name
        with path.open("xb") as stream:
            stream.write(data)
        return path

    def result(self):
        return json.loads((self.out / "evidence.json").read_text())


class Android(Fixture):
    def setUp(self):
        super().setUp()
        self.serial = "127.0.0.1:5585"
        self.token = "0123456789abcdef"
        identity = dict(instance="Lab_1", serial=self.serial, android_id=self.token, dedicated=True)
        self.host_config = (
            'bst.instance.Nougat32.adb_port="5555"\n'
            'bst.instance.Nougat32.status.adb_port="5555"\n'
            'bst.instance.Tiramisu64.adb_port="5555"\n'
            'bst.instance.Tiramisu64.status.adb_port="5556"\n'
            'bst.instance.Lab_1.adb_port="5585"\n'
            'bst.instance.Lab_1.status.adb_port="5585"\n')
        config_dir = self.root / "BlueStacks_nxt"
        config_dir.mkdir()
        config_path = config_dir / "bluestacks.conf"
        config_path.write_text(self.host_config)
        self.args = SimpleNamespace(instance="Lab_1", serial=self.serial, package=android.PACKAGE,
                                    player=self.file("HD-Player.exe"), adb=self.file("HD-Adb.exe"),
                                    apk=self.file("new app.apk"), aapt=None,
                                    host_config=config_path,
                                    allowlist=self.file("guest.json", json.dumps(identity).encode()))
        self.calls = []
        self.gles = "GLES: NVIDIA, GeForce RTX 3060, GLES 3"
        self.vk = '{"deviceName":"NVIDIA GeForce RTX 3060","deviceType":2}'
        self.images = [png()] * 3
        self.stats = [stats(10), stats(30)]

    def fake(self, argv, **kwargs):
        self.assertTrue(kwargs["check"])
        self.assertGreater(kwargs["timeout"], 0)
        self.assertFalse(kwargs.get("shell"))
        self.assertEqual(argv[:3], [str(self.args.adb), "-s", self.serial])
        cmd = " ".join(argv[3:])
        self.calls.append(cmd)
        replies = {
            "connect " + self.serial: "connected to " + self.serial,
            "shell getprop sys.boot_completed": "1", "get-serialno": self.serial,
            "shell settings get secure android_id": self.token,
            "shell dumpsys SurfaceFlinger": self.gles, "shell cmd gpu vkjson": self.vk,
            "shell getprop ro.product.cpu.abilist": "x86_64",
            "install -r " + str(self.args.apk): "Success",
            "shell pm path " + android.PACKAGE: "package:/data/app/example/base.apk",
            "shell sha256sum /data/app/example/base.apk": evidence.digest(self.args.apk),
            "shell cmd package resolve-activity --brief -a android.intent.action.MAIN "
            "-c android.intent.category.LAUNCHER " + android.PACKAGE: android.PACKAGE + "/.Main",
            "shell date +%s": "1797012345", "shell am start -W -n " + android.PACKAGE + "/.Main": "Status: ok",
            "shell pidof " + android.PACKAGE: "42", "shell wm size": "Physical size: 2x1",
            "logcat -d -v epoch --pid=42 -T 1797012345.000": "1797012346.234 42 fixture",
        }
        if cmd == "exec-out screencap -p":
            value = self.images.pop(0)
            if value is None:
                raise subprocess.CalledProcessError(3, argv, stderr=b"lost")
        elif cmd == "shell dumpsys gfxinfo " + android.PACKAGE + " framestats":
            value = self.stats.pop(0).encode()
        else:
            value = replies[cmd].encode()
        return subprocess.CompletedProcess(argv, 0, stdout=value)

    def trial(self):
        run = evidence.Run(self.out, android.STEPS)
        with (patch("platform.system", return_value="Windows"), patch("time.sleep"),
              patch.dict(os.environ, {"PROGRAMDATA": str(self.root)}),
              patch("subprocess.run", side_effect=self.fake) as command,
              patch("subprocess.Popen") as player):
            player.return_value.pid = 1
            player.return_value.poll.return_value = None
            run.execute(lambda: android.drive(run, self.args))
            self.player_called = player.called
            self.command_called = command.called
            if not self.calls:
                player.assert_not_called()
                command.assert_not_called()
        return self.result()

    def test_session(self):
        report = self.trial()
        self.assertEqual(report["status"], "PASS", report.get("error"))
        self.assertEqual((self.out / "screen-1.png").read_bytes(), png())
        self.assertEqual(json.loads((self.out / "frames.json").read_text()),
                         {"unit": "ns", "intended_vsync_and_completed": [[30, 40]]})
        self.assertIn("logcat -d -v epoch --pid=42 -T 1797012345.000", self.calls)

    def assert_blocked_before_commands(self):
        self.out = self.root / ("blocked-" + str(len(list(self.root.iterdir()))))
        result = self.trial()
        self.assertEqual(result["status"], "BLOCKED", result.get("error"))
        self.assertFalse(self.player_called)
        self.assertFalse(self.command_called)
        self.assertFalse(self.calls)

    def rewrite_identity(self, **changes):
        identity = json.loads(self.args.allowlist.read_text())
        identity.update(changes)
        self.args.allowlist.write_text(json.dumps(identity))

    def test_protected_instances_matching_allowlist(self):
        for name in ("Nougat32", "Tiramisu64", "nougat32", "TIRAMISU64"):
            with self.subTest(instance=name):
                self.args.instance = name
                self.rewrite_identity(instance=name)
                self.assert_blocked_before_commands()

    def test_dedicated_marker_required(self):
        for marker in (None, False, 1, "true"):
            with self.subTest(marker=marker):
                self.rewrite_identity(dedicated=marker)
                self.assert_blocked_before_commands()
        identity = json.loads(self.args.allowlist.read_text())
        del identity["dedicated"]
        self.args.allowlist.write_text(json.dumps(identity))
        self.assert_blocked_before_commands()

    def test_missing_host_config(self):
        for value in (None, self.root / "absent.conf"):
            with self.subTest(config=value):
                self.args.host_config = value
                self.assert_blocked_before_commands()

    def test_copied_config_rejected(self):
        self.args.host_config = self.file("copy.conf", self.host_config.encode())
        self.assert_blocked_before_commands()

    def test_host_mapping_fail_closed(self):
        config = self.host_config
        cases = {
            "selected missing": config.replace('bst.instance.Lab_1.adb_port="5585"\n', ""),
            "active missing": config.replace('bst.instance.Lab_1.status.adb_port="5585"\n', ""),
            "protected missing": "\n".join(line for line in config.splitlines()
                                              if "Nougat32" not in line),
            "protected field missing": config.replace(
                'bst.instance.Tiramisu64.status.adb_port="5556"\n', ""),
            "duplicate selected": config + 'bst.instance.Lab_1.adb_port="5585"\n',
            "duplicate active": config + 'bst.instance.Lab_1.status.adb_port="5585"\n',
            "duplicate protected": config + 'bst.instance.Nougat32.adb_port="5555"\n',
            "conflicting duplicate": config + 'bst.instance.Lab_1.adb_port="5590"\n',
            "configured mismatch": config.replace('Lab_1.adb_port="5585"', 'Lab_1.adb_port="5586"'),
            "active mismatch": config.replace('Lab_1.status.adb_port="5585"',
                                               'Lab_1.status.adb_port="5586"'),
            "invalid port": config.replace('Lab_1.adb_port="5585"', 'Lab_1.adb_port="65536"'),
            "unquoted port": config.replace('Lab_1.adb_port="5585"', 'Lab_1.adb_port=5585'),
            "malformed mapping": config + 'bst.instance.Lab_1.adb_port\n',
            "ambiguous names": config + 'bst.instance.lab_1.adb_port="5590"\n',
            "other guest endpoint": config + 'bst.instance.Other.adb_port="5585"\n'
                'bst.instance.Other.status.adb_port="5585"\n',
        }
        for label, text in cases.items():
            with self.subTest(case=label):
                self.args.host_config.write_text(text)
                self.assert_blocked_before_commands()

    def test_protected_endpoint_reuse(self):
        for port in (5555, 5556, 5590):
            with self.subTest(port=port):
                self.args.serial = f"127.0.0.1:{port}"
                self.rewrite_identity(serial=self.args.serial)
                text = self.host_config.replace('Lab_1.adb_port="5585"',
                                                f'Lab_1.adb_port="{port}"').replace(
                    'Lab_1.status.adb_port="5585"', f'Lab_1.status.adb_port="{port}"')
                if port == 5590:
                    text = text.replace('Tiramisu64.status.adb_port="5556"',
                                        'Tiramisu64.status.adb_port="5590"')
                self.args.host_config.write_text(text)
                self.assert_blocked_before_commands()

    def test_duplicate_allowlist_keys(self):
        text = self.args.allowlist.read_text()
        self.args.allowlist.write_text(text[:-1] + ', "dedicated": true}')
        self.assert_blocked_before_commands()

    def test_partial_subprocess_failure(self):
        self.images[1] = None
        result = self.trial()
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["steps"]["capture"], "FAIL")
        self.assertEqual(result["steps"]["framestats"], "NOT_RUN")
        self.assertEqual(result["steps"]["logcat"], "PASS")
        self.assertTrue((self.out / "screen-0.png").exists())

    def test_software(self):
        self.gles = "GLES: NVIDIA, ANGLE (Google SwiftShader), ES"
        self.assertEqual(self.trial()["steps"]["graphics"], "BLOCKED")
        self.assertFalse(any(c.startswith("install") for c in self.calls))

    def test_ambiguous_or_missing_graphics(self):
        for gles, vk in [(self.gles, self.vk.replace(":2", ":4")), ("", self.vk), (self.gles, ""), (self.gles, self.vk * 2),
                         (self.gles, self.vk + " lavapipe"), ("GLES: NVIDIA, unknown, ES", self.vk)]:
            with self.assertRaises(evidence.Blocked):
                android.graphics(gles, vk)

    def test_explicit_serial(self):
        self.args.serial = None
        self.assertEqual(self.trial()["status"], "BLOCKED")
        self.assertFalse(self.calls)

    def test_missing_guest_token(self):
        self.args.allowlist = self.file("incomplete.json", b"{}")
        self.assertEqual(self.trial()["steps"]["inputs"], "BLOCKED")
        self.assertFalse(self.calls)

    def test_no_new_frames(self):
        self.stats = [stats(10), stats(10)]
        self.assertEqual(self.trial()["steps"]["framestats"], "BLOCKED")
        self.assertTrue((self.out / "screen-2.png").exists())

    def test_wrong_dimensions(self):
        self.images[0] = png(3, 3)
        self.assertEqual(self.trial()["steps"]["capture"], "FAIL")

    def test_wrong_guest(self):
        self.token = "other"
        self.assertEqual(self.trial()["steps"]["identity"], "BLOCKED")
        self.assertFalse(any(c.startswith("install") for c in self.calls))

    def test_missing_apk(self):
        self.args.apk = self.root / "missing.apk"
        self.assertEqual(self.trial()["steps"]["inputs"], "BLOCKED")

    def test_bad_png(self):
        self.images[0] = png()[:-5]
        self.assertEqual(self.trial()["steps"]["capture"], "FAIL")

    def test_gfxinfo(self):
        self.assertEqual(android.frames(stats(5), "42"), {5: 15})
        for text in (stats(5).replace("FrameCompleted", "Dropped"), "no stats", stats(5).replace("42", "43")):
            with self.assertRaises(evidence.Blocked):
                android.frames(text, "42")


class Evidence(Fixture):
    def test_safe_paths(self):
        with self.assertRaises(evidence.Blocked):
            evidence.Run("relative", ["case"])
        run = evidence.Run(self.out, ["case"])
        with self.assertRaises(FileExistsError):
            evidence.Run(self.out, ["case"])
        with self.assertRaises(ValueError):
            run.save("../escape", b"")
        run.save("proof", b"one")
        with self.assertRaises(FileExistsError):
            run.save("proof", b"two")
        self.assertEqual((self.out / "proof").read_bytes(), b"one")

    def test_simbox_no_assets(self):
        run = evidence.Run(self.out, ["platform", "assets", "dependencies"])
        args = SimpleNamespace(xcode=None, runtime=None, official_assets=False)
        with patch("subprocess.run") as command:
            self.assertEqual(run.execute(lambda: simbox.drive(run, args)), "BLOCKED")
            command.assert_not_called()
        self.assertEqual(self.result()["simulator"], "NOT_RUN")

    def test_golden_immutable(self):
        run = evidence.Run(self.out, ["golden"])
        ref = self.file("approved.png", png())
        manifest = dict(approved=True, environment={"driver": "a"}, png_sha256=evidence.digest(ref))
        approval = self.file("approved.json", json.dumps(manifest).encode())
        with self.assertRaises(evidence.Blocked):
            rtx.compare(run, approval, ref, {"driver": "b"}, ref)
        with self.assertRaises(ValueError):
            rtx.compare(run, approval, ref, {"driver": "a"}, self.file("other.png"))
        self.assertEqual(ref.read_bytes(), png())
        rtx.compare(run, approval, ref, {"driver": "a"}, self.file("same.png", png()))

    def test_native_no_approval(self):
        run = evidence.Run(self.out, ["inputs", "benchmark", "replay", "golden"])
        packet = self.file("packet.json")
        self.file("agentic-bench.exe")
        self.file("parity-capture.exe")
        args = SimpleNamespace(packet=packet, examples=self.root, width=128, height=256,
                               dpr=1, time_ms=5, approval=None, golden=None)
        adapter = dict(name="NVIDIA GeForce RTX 3060", vendor=0x10de, device=2,
                       device_type="DiscreteGpu", backend="Vulkan", capabilities=3,
                       driver="NVIDIA", driver_info="driver 1", debug="test")
        report = dict(status="PASS", adapter=adapter, warmups=10, packet_sha256=evidence.digest(packet),
                      samples=[dict(completed_ms=i) for i in range(1, 101)])

        def command(binary, *params, **kwargs):
            if binary.name == "agentic-bench.exe":
                return json.dumps(report)
            run.save("capture.png", png(128, 256))
            run.save("capture.png.overlay.png", png(128, 256))
            return "Adapter: test\n" + json.dumps(dict(status="PASS", packet_sha256=evidence.digest(packet),
                width=128, height=256, dpr=1, time_ms=5, missing_glyphs=0, nontransparent_pixels=1,
                bundled_font_sha256=[], font_diagnostics=[]))

        with patch("platform.system", return_value="Windows"), patch.object(run, "command", command):
            self.assertEqual(run.execute(lambda: rtx.drive(run, args)), "BLOCKED")
        self.assertEqual(self.result()["steps"]["golden"], "BLOCKED")
        timings = json.loads((self.out / "timings.json").read_text())
        self.assertEqual(timings["nearest_rank_ms"], {"p50": 50, "p95": 95, "p99": 99})
        adapter["device_type"] = "Cpu"
        with self.assertRaises(evidence.Blocked):
            rtx.validate(report, evidence.digest(packet))


if __name__ == "__main__":
    unittest.main()
