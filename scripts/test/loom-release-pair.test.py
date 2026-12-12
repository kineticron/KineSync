"""Pinned-blob tests plus full Git checkouts with KINESYNC_TEST_FULL_CHECKOUT=1."""
import base64
import hashlib
import importlib.util
import json
import os
import shlex
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/loom-benchmark"))
import release_pair as pair
import release_probes as probes


class ReleasePair(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(tempfile.mkdtemp(dir=os.environ["KINESYNC_TEST_RETAIN_ROOT"], prefix="release-pair-")).resolve()
        policy = pair.load_policy()
        directory = ROOT / pair.PREFIX
        cls.harness = SimpleNamespace(
            policy=policy, head=pair.git(ROOT, "rev-parse", "HEAD").strip().decode(),
            patch=(directory / "android-pair-policy.patch").read_bytes(),
            limits=policy.strict_json((directory / "android-pair-policy.json").read_bytes()))
        objects = pair.git(ROOT, "rev-parse", "--path-format=absolute", "--git-path", "objects")
        cls.receipts = {}
        for variant, (head, _) in pair.SOURCES.items():
            repo = cls.root / variant
            subprocess.run(["git", "init", "-q", "--template=", str(repo)], check=True)
            (repo / ".git/objects/info/alternates").write_bytes(objects)
            files = [pair.GPU, pair.VIEW, "ExpoLyrics/package.json", "ExpoLyrics/package-lock.json",
                     "ExpoLyrics/.npmrc", "native/lyrics-renderer/Cargo.lock", pair.CARGO]
            if variant == "loom":
                files.append(pair.VENDOR)
            for name in files:
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(pair.git(ROOT, "show", head + ":" + name))
                path.chmod(0o644)
            cls.receipts[variant] = pair.verify_files(cls.harness, repo, variant, prepare=True)

    def test_release_and_identity(self):
        baseline, parents = pair.SOURCES["baseline"]
        candidate, other = pair.SOURCES["loom"]
        self.assertEqual(pair.git(ROOT, "rev-parse", "v1.3.0^{commit}").decode().strip(), baseline)
        pair.verify_head(ROOT, self.harness.head)
        with self.assertRaises(ValueError):
            pair.verify_head(ROOT, baseline)
        for head, wrong in [(candidate, other), (baseline, other), (baseline, parents + other)]:
            with self.assertRaises(ValueError):
                pair.verify_source("baseline", head, wrong)

        # Source regression only. AGP/CMake execution requires the hosted build.
        source = (ROOT / pair.PREFIX / "build.sh").read_text()
        start = source.index("      components.finalizeDsl { android ->")
        end = source.index("        if (android.compileSdk", start)
        block = source[start:end]
        condition = "if (plugin == 'com.android.application' || android.externalNativeBuild.cmake.path != null) {"
        self.assertEqual(block.count(condition), 1)
        self.assertIn("if (nativePool != null)", block)
        self.assertIn("if (nativePool != '1') throw new GradleException('Invalid native job pool')", block)
        self.assertIn("throw new GradleException(\"Conflicting native pool arguments", block)
        for argument in ("-DCMAKE_JOB_POOLS=kinesync_native=1",
                         "-DCMAKE_JOB_POOL_COMPILE=kinesync_native",
                         "-DCMAKE_JOB_POOL_LINK=kinesync_native"):
            self.assertEqual(block.count(argument), 1)

    def test_external_runtime_rejected_before_device_access(self):
        env = dict(os.environ, KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA=pair.SOURCES["baseline"][0],
                   KINESYNC_EXPECTED_HARNESS_SHA=self.harness.head)
        result = subprocess.run([sys.executable, "-B", str(ROOT / pair.PREFIX / "run.py"),
                                 "--release-pair", "--build-harness", str(ROOT),
                                 "--baseline", "b", "--loom", "l", "--apk-dir", "a",
                                 "--output", str(self.root / "unexpected")],
                                capture_output=True, text=True, env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Release runtime HEAD differs from external identity", result.stderr)
        self.assertFalse((self.root / "unexpected").exists())

    def test_partial_index_rejected_before_any_overlay(self):
        # Reuse the small blob fixture. Only this fresh fixture's HEAD and index change.
        repo = self.root / "baseline"
        head, _ = pair.SOURCES["baseline"]
        relative = "ExpoLyrics/package.json"
        before = (repo / pair.GPU).read_bytes()
        pair.git(repo, "update-ref", "--no-deref", "HEAD", head)
        pair.git(repo, "add", "--", relative)
        for flag in ("skip-worktree", "assume-unchanged"):
            pair.git(repo, "update-index", "--" + flag, "--", relative)
            with self.assertRaisesRegex(ValueError, "sparse/assumed"):
                pair.source_receipt(self.harness, repo, "baseline", prepare=True)
            pair.git(repo, "update-index", "--no-" + flag, "--", relative)
        # Omitted tracked paths appear as staged deletions in the partial index.
        with self.assertRaisesRegex(ValueError, "Staged source changes"):
            pair.source_receipt(self.harness, repo, "baseline", prepare=True)
        self.assertEqual((repo / pair.GPU).read_bytes(), before)

    def test_exact_overlay_and_dependencies(self):
        for variant, (head, _) in pair.SOURCES.items():
            repo = self.root / variant
            original = pair.git(ROOT, "show", head + ":" + pair.GPU)
            result = (repo / pair.GPU).read_bytes()
            self.assertEqual(result.count(b"const REQUIRED_UNIFORM_BINDING_SIZE:"), 1)
            if variant == "baseline":
                block = b"".join(line[1:] for line in self.harness.patch.splitlines(True) if line.startswith(b"+ "))
                self.assertEqual(result.replace(block, b"", 1), original)
                with self.assertRaises(ValueError):
                    pair.verify_files(self.harness, repo, variant, prepare=True)
            else:
                self.assertEqual(result, original)
                lock = json.loads((repo / "ExpoLyrics/package-lock.json").read_bytes())
                vendor = (repo / pair.VENDOR).read_bytes()
                self.assertEqual(lock["packages"]["node_modules/react-native-loom"]["integrity"],
                                 "sha512-" + base64.b64encode(hashlib.sha512(vendor).digest()).decode())
            self.assertEqual(pair.verify_files(self.harness, repo, variant, prepare=False), self.receipts[variant])

    def test_tamper(self):
        repo = self.root / "loom"
        for relative in [pair.GPU, "ExpoLyrics/package-lock.json", pair.VENDOR, pair.CARGO]:
            path = repo / relative
            data = path.read_bytes()
            try:
                path.write_bytes(data + b"!")
                with self.assertRaises(ValueError):
                    pair.verify_files(self.harness, repo, "loom", prepare=False)
                path.write_bytes(data)
                path.chmod(0o755)
                with self.assertRaises(ValueError):
                    pair.verify_files(self.harness, repo, "loom", prepare=False)
            finally:
                path.write_bytes(data)
                path.chmod(0o644)

    def test_probes(self):
        for variant in pair.SOURCES:
            original = (self.root / variant / pair.VIEW).read_text()
            generated = probes.instrument(original, variant)
            for state in ("presentSample", "track", "anchor", "error", "presented", "surfaceDestroyed", "waiting", "scroll"):
                self.assertEqual(generated.count("state=" + state + " "), 1)
            self.assertIn(probes.SCROLL[variant][1], generated)
            self.assertNotIn('state=metrics ', generated)
            self.assertIn('nativeMetrics=', generated)
            # Common observations are made only in the unique successful-result
            # branch, after the production current revision/generation rejection.
            self.assertLess(generated.index('frameRevision != requestedRevision'),
                            generated.index('benchmarkPresents++'))
            self.assertIn('benchmarkNow - benchmarkSampleNativeMs >= 1000.0', generated)
            fields = pair.rust_features(self.root / variant, variant)
            self.assertEqual(fields['rust_features'],
                             'dev-render-metrics' if variant == 'baseline' else '')
            self.assertEqual(fields['native_metrics_comparable'], 'false')
            self.assertEqual(fields['measurement'], pair.MEASUREMENT)
            self.assertEqual(fields['generated_view_sha256'], probes.GENERATED[variant])
            # Execute the adapted real builder with only external cargo/rustup
            # replaced by retained fixture executables. This proves the selected
            # command and archive-copy path, not a real Rust compilation.
            builder = pair.git(ROOT, 'show', self.harness.head + ':scripts/build-rust-lyrics-android.sh').decode()
            script = self.root / (variant + '-rust-builder.sh')
            adapted = pair.adapt_rust_builder(builder, variant)
            script.write_text(adapted)
            if variant == 'loom':
                self.assertEqual(adapted, builder)
            else:
                self.assertEqual(adapted.count('--features dev-render-metrics'), 1)
            for bad in (builder.replace('--lib --release --locked', '--lib --release'), builder + builder):
                with self.assertRaises(ValueError):
                    pair.adapt_rust_builder(bad, variant)
            fixture = self.root / ('rust-' + variant)
            (fixture / 'bin').mkdir(parents=True)
            source = fixture / 'source'
            (source / pair.CARGO).parent.mkdir(parents=True)
            (source / pair.CARGO).write_bytes((self.root / variant / pair.CARGO).read_bytes())
            (source / 'ExpoLyrics/modules/kinesync-rust-lyrics/android').mkdir(parents=True)
            (fixture / 'ndk').mkdir()
            (fixture / 'ndk/source.properties').write_text('fixture only')
            cargo = fixture / 'bin/cargo'
            cargo.write_text("#!/bin/bash\nset -eu\n" +
                'printf "%s\\n" "$*" >> "$TEST_COMMANDS"\n' +
                'if [[ "$*" == *"build --manifest-path"* ]]; then\n' +
                '  mkdir -p "$CARGO_TARGET_DIR/x86_64-linux-android/release"\n' +
                '  printf fixture > "$CARGO_TARGET_DIR/x86_64-linux-android/release/liblyrics_renderer.a"\nfi\n')
            cargo.chmod(0o755)
            rustup = fixture / 'bin/rustup'
            rustup.write_text('#!/bin/sh\nexit 0\n')
            rustup.chmod(0o755)
            commands = fixture / 'commands.txt'
            env = dict(os.environ, PATH=str(fixture / 'bin') + os.pathsep + os.environ['PATH'],
                       KINESYNC_ANDROID_SOURCE_ROOT=str(source), KINESYNC_ANDROID_RETAIN_OUTPUTS='1',
                       CARGO_TARGET_DIR=str(fixture / 'target'), ANDROID_NDK_HOME=str(fixture / 'ndk'),
                       TEST_COMMANDS=str(commands), TEST_BIN=str(fixture / 'bin'))
            # Shell functions invoke retained fixture scripts explicitly, so tests
            # also run on noexec tmpfs without changing mounts or installing tools.
            invocation = ('cargo() { bash "$TEST_BIN/cargo" "$@"; }; '
                          'rustup() { bash "$TEST_BIN/rustup" "$@"; }; '
                          'export -f cargo rustup; bash "$1" x86_64')
            subprocess.run(['bash', '-c', invocation, 'fixture', str(script)],
                           check=True, env=env, capture_output=True)
            line = next(line for line in commands.read_text().splitlines() if 'build --manifest-path' in line)
            args = shlex.split(line)
            self.assertEqual('--features' in args, variant == 'baseline')
            if variant == 'baseline':
                self.assertEqual(args[args.index('--features') + 1], 'dev-render-metrics')
            self.assertIn('--release', args)
            self.assertIn('--locked', args)
            self.assertEqual((source / 'ExpoLyrics/modules/kinesync-rust-lyrics/android/src/main/jniLibs/x86_64/liblyrics_renderer.a').read_bytes(), b'fixture')
            with self.assertRaises(ValueError):
                probes.instrument(original, "loom" if variant == "baseline" else "baseline")

    def test_receipts_before_trials(self):
        for variant, fields in self.receipts.items():
            metro = self.root / (variant + "-metro")
            metro.mkdir()
            receipt = metro / "android-pair-policy.json"
            receipt.write_text(json.dumps(fields))
            apks = self.root / "apks"
            apk = apks / variant / f"{variant}.apk"
            apk.parent.mkdir(parents=True)
            payload = b"fixture hash only"
            info = self.root / (variant + "-build-info.txt")
            text = (f"source_sha={fields['source_sha']}\nharness_sha={self.harness.head}\n"
                    f"apk_sha256={pair.sha(payload)}\n"
                    + "".join(f"android_pair_{k}={v}\n" for k, v in fields.items()))
            def validate():
                pair.validate_receipt(self.harness, self.root, variant, fields, apks)
            info.write_text(text)
            apk.write_bytes(payload)
            validate()
            # A matching flat decoy must never hide a changed staged APK.
            (apks / apk.name).write_bytes(payload)
            apk.write_bytes(payload + b"!")
            with self.assertRaisesRegex(ValueError, "APK receipt hash mismatch"):
                validate()
            apk.write_bytes(payload)
            for bad in [text.replace("android_pair_runtime_sha=", "android_pair_runtime_sha=wrong"),
                        text + "source_sha=duplicate\n", text.replace("apk_sha256=", "apk_sha256=wrong")]:
                info.write_text(bad)
                with self.assertRaises(ValueError):
                    validate()
            info.write_text(text)
            receipt.write_text(json.dumps(dict(fields, gpu_result_sha256="bad")))
            with self.assertRaises(ValueError):
                validate()


@unittest.skipUnless(os.environ.get("KINESYNC_TEST_FULL_CHECKOUT") == "1",
                     "requires reviewed HEAD, release tag and space for three full checkouts")
class FullCheckout(unittest.TestCase):
    """Exercise the production Git gates in disposable clones, without npm or a device."""

    @classmethod
    def setUpClass(cls):
        cls.head = pair.git(ROOT, "rev-parse", "HEAD").decode().strip()
        # Never silently exercise an older committed policy with an uncommitted test.
        for relative in (pair.PREFIX + "release_pair.py", pair.PREFIX + "release_probes.py",
                         "scripts/test/loom-release-pair.test.py"):
            if pair.git(ROOT, "show", cls.head + ":" + relative) != (ROOT / relative).read_bytes():
                raise RuntimeError("Full checkout tests require the exact reviewed files at HEAD")
        cls.root = Path(tempfile.mkdtemp(dir=os.environ["KINESYNC_TEST_RETAIN_ROOT"],
                                        prefix="full-release-pair-")).resolve()
        print("Retained full checkout fixtures", cls.root)

        def checkout(name, head):
            repo = cls.root / name
            subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout",
                            str(ROOT), str(repo)], check=True)
            subprocess.run(["git", "-C", str(repo), "checkout", "--quiet", "--detach", head],
                           check=True, umask=0o022)
            return repo

        cls.build = checkout("harness", cls.head)
        spec = importlib.util.spec_from_file_location("checked_release_pair",
                                                      cls.build / pair.PREFIX / "release_pair.py")
        cls.policy = importlib.util.module_from_spec(spec)
        # Untracked bytecode in a harness is intentionally rejected.
        if not sys.dont_write_bytecode:
            raise RuntimeError("Run full checkout tests with python3 -B")
        spec.loader.exec_module(cls.policy)
        cls.env = dict(KINESYNC_EXPECTED_HARNESS_SHA=cls.head,
                       KINESYNC_EXPECTED_RUNTIME_HARNESS_SHA=cls.head)
        with patch.dict(os.environ, cls.env):
            cls.harness = cls.policy.Harness(cls.build)
        cls.paths = {v: checkout(v, head) for v, (head, _) in cls.policy.SOURCES.items()}

    def test_harness_dependencies_and_external_pins(self):
        for key in self.env:
            with self.subTest(key=key), patch.dict(os.environ, {**self.env, key: "0" * 40}):
                with self.assertRaises(ValueError):
                    self.policy.Harness(self.build)
        with patch.dict(os.environ, self.env):
            for name in ("android-pair-policy.py", "release_probes.py", "retain-node-cleanup.cjs"):
                path = self.build / pair.PREFIX / name
                data = path.read_bytes()
                try:
                    path.write_bytes(data + b"\nINVALID_DEPENDENCY\n")
                    with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Dirty benchmark harness"):
                        self.policy.Harness(self.build)
                    with self.assertRaisesRegex(ValueError, "Unexpected bytes or mode"):
                        self.harness.build_dependency(pair.PREFIX + name)
                finally:
                    path.write_bytes(data)

    def test_source_gates_and_artifacts(self):
        output = self.root / "evidence"
        output.mkdir()
        apks = self.root / "apks"
        for variant, repo in self.paths.items():
            def prepare():
                return self.policy.source_receipt(self.harness, repo, variant, prepare=True)

            relative = "ExpoLyrics/package.json"
            path = repo / relative
            original = path.read_bytes()
            for flag in ("skip-worktree", "assume-unchanged"):
                pair.git(repo, "update-index", "--" + flag, "--", relative)
                with self.subTest(variant=variant, flag=flag), self.assertRaisesRegex(ValueError, "sparse/assumed"):
                    prepare()
                pair.git(repo, "update-index", "--no-" + flag, "--", relative)
            path.write_bytes(original + b" ")
            with self.assertRaisesRegex(ValueError, "Dirty source"):
                prepare()
            pair.git(repo, "add", "--", relative)
            path.write_bytes(original)
            with self.assertRaisesRegex(ValueError, "Staged source"):
                prepare()
            pair.git(repo, "add", "--", relative)
            receipt = prepare()
            for directory in (".benchmark-private", "ExpoLyrics/node_modules", "retained-instead-of-deleted"):
                (repo / directory).mkdir()
                (repo / directory / "fixture").write_bytes(b"generated")
            metro = output / (variant + "-metro")
            metro.mkdir()
            (metro / "android-pair-policy.json").write_text(json.dumps(receipt))
            apk = apks / variant / f"{variant}.apk"
            apk.parent.mkdir(parents=True)
            apk.write_bytes(b"hash fixture only: " + variant.encode())
            (output / (variant + "-build-info.txt")).write_text(
                f"source_sha={receipt['source_sha']}\nharness_sha={self.head}\n"
                f"apk_sha256={pair.sha(apk.read_bytes())}\n"
                + "".join(f"android_pair_{key}={value}\n" for key, value in receipt.items()))

        self.policy.validate_inputs(self.harness, output, self.paths, apks)
        report = json.loads((output / "runtime-transport-attestation.json").read_bytes())
        self.assertEqual(report["build_h"], self.head)
        self.assertEqual(report["runtime_h"], self.head)
        for variant, repo in self.paths.items():
            record = report["variants"][variant]
            self.assertEqual(record["source_sha"], pair.SOURCES[variant][0])
            self.assertEqual(record["apk_sha256"], pair.sha((apks / variant / f"{variant}.apk").read_bytes()))
            gpu = repo / pair.GPU
            original = gpu.read_bytes()
            gpu.write_bytes(original + b" ")
            with self.assertRaisesRegex(ValueError, "Unexpected bytes or mode"):
                self.policy.source_receipt(self.harness, repo, variant)
            gpu.write_bytes(original)
            (repo / "unexpected.txt").write_bytes(b"unapproved")
            with self.assertRaisesRegex(ValueError, "Unexpected untracked"):
                self.policy.source_receipt(self.harness, repo, variant)


if __name__ == "__main__":
    unittest.main()
