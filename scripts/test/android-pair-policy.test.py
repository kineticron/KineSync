"""Retained synthetic host fixtures, not actual-source/native proof."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
VALUE = os.environ.get("KINESYNC_TEST_RETAIN_ROOT")
if not VALUE or not Path(VALUE).is_absolute():
    raise RuntimeError("absolute KINESYNC_TEST_RETAIN_ROOT required")
RETAIN_ROOT = Path(VALUE)
RETAIN_ROOT.mkdir(parents=True, exist_ok=True)
spec = importlib.util.spec_from_file_location("pair", ROOT / "scripts/loom-benchmark/android-pair-policy.py")
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="per-variant-policy-", dir=RETAIN_ROOT))
        print("retained fixture", self.root)
        self.patch = (ROOT / "scripts/loom-benchmark/android-pair-policy.patch").read_bytes()
        self.policy = pair.strict_json((ROOT / "scripts/loom-benchmark/android-pair-policy.json").read_bytes())
        lines = self.patch.splitlines(keepends=True)
        context = b"".join(l[1:] for l in lines if l.startswith(b" "))
        self.added = b"".join(l[1:] for l in lines if l.startswith(b"+") and not l.startswith(b"+++ "))
        self.sources = {}
        self.old = {}
        self.new = {}
        self.heads = {}
        for variant in ("baseline", "loom"):
            source = self.root / variant
            source.mkdir()
            template = self.root / (variant + "-template")
            template.mkdir()
            pair.git(source, "init", "-q", "--template=" + str(template))
            target = source / pair.GPU
            target.parent.mkdir(parents=True)
            original = variant.encode() + b" fixture prefix\n" + context + b"unchanged tuning fixture\n"
            target.write_bytes(original)
            pair.git(source, "add", "--", pair.GPU)
            self.commit(source, "fixture parent")
            parent = pair.git(source, "rev-parse", "HEAD").decode().strip()
            (source / "marker").write_text(variant)
            pair.git(source, "add", "--", "marker")
            self.commit(source, "fixture original")
            head = pair.git(source, "rev-parse", "HEAD").decode().strip()
            ordered_parents = [parent]
            if variant == "loom":
                tree = pair.git(source, "rev-parse", "HEAD^{tree}").decode().strip()
                merge = pair.git(source, "-c", "user.name=Fixture", "-c",
                                 "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
                                 "commit-tree", tree, "-p", head, "-p", parent,
                                 data=b"synthetic two-parent original\\n").decode().strip()
                ordered_parents = [head, parent]
                pair.git(source, "update-ref", "HEAD", merge)
                head = merge
            self.sources[variant], self.old[variant], self.heads[variant] = source, original, head
            self.policy["variants"][variant] = dict(
                source_sha=head, parents=ordered_parents,
                original_blob=pair.blob(original), original_sha256=pair.sha(original),
                result_blob="0"*40, result_sha256="0"*64)
        # Explicit synthetic boundary. Production source constants remain fixed on disk.
        self.saved = pair.SOURCES
        pair.SOURCES = self.heads.copy()
        for variant in self.sources:
            offset, added = pair.insertion(self.patch, self.old[variant], self.policy)
            result = self.old[variant][:offset] + added + self.old[variant][offset:]
            self.new[variant] = result
            self.policy["variants"][variant].update(result_blob=pair.blob(result), result_sha256=pair.sha(result))

    def tearDown(self):
        pair.SOURCES = self.saved
        # No fixture cleanup.

    def commit(self, source, message):
        pair.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", message)

    def apply(self, variant="baseline", expected=None):
        return pair.prepare(self.sources[variant], variant, self.policy, self.patch, self.root,
                            expected or self.heads[variant])

    def test_distinct_variants_share_exact_android_bytes(self):
        for variant in self.sources:
            self.assertEqual(self.apply(variant), self.new[variant])
            self.assertEqual((self.sources[variant] / pair.GPU).read_bytes(), self.new[variant])
            self.assertEqual(pair.parents(self.sources[variant], self.heads[variant]),
                             self.policy["variants"][variant]["parents"])
        self.assertNotEqual(self.new["baseline"], self.new["loom"])
        self.assertEqual(self.policy["android_block_sha256"], pair.sha(self.added))

    def test_shallow_boundary_raw_parent_guard(self):
        (self.sources["baseline"] / ".git/shallow").write_text(self.heads["baseline"] + "\n")
        self.assertEqual(pair.git(self.sources["baseline"], "show", "-s", "--format=%P", "HEAD").strip(), b"")
        self.assertEqual(self.apply(), self.new["baseline"])

    def test_wrong_parent(self):
        self.policy["variants"]["baseline"]["parents"] = ["2"*40]
        with self.assertRaises(ValueError): self.apply()

    def test_wrong_parent_order(self):
        self.policy["variants"]["loom"]["parents"].reverse()
        with self.assertRaises(ValueError): self.apply("loom")

    def test_wrong_source(self):
        with self.assertRaises(ValueError): self.apply(expected="3"*40)

    def test_wrong_variant_checkout(self):
        with self.assertRaises(ValueError):
            pair.prepare(self.sources["baseline"], "loom", self.policy, self.patch,
                         self.root, self.heads["baseline"])

    def test_patch_tamper(self):
        self.patch += b"tamper\n"
        with self.assertRaises(ValueError): self.apply()

    def test_extra_path_even_rehashed(self):
        self.patch += b"diff --git a/other b/other\n"
        self.policy["patch_sha256"] = pair.sha(self.patch)
        with self.assertRaises(ValueError): self.apply()

    def test_result_mismatch_no_source_write(self):
        self.policy["variants"]["baseline"]["result_sha256"] = "4"*64
        with self.assertRaises(ValueError): self.apply()
        self.assertEqual((self.sources["baseline"] / pair.GPU).read_bytes(), self.old["baseline"])

    def test_original_mismatch(self):
        self.policy["variants"]["loom"]["original_blob"] = "5"*40
        with self.assertRaises(ValueError): self.apply("loom")

    def test_dirty_source(self):
        (self.sources["baseline"] / pair.GPU).write_bytes(b"tampered")
        with self.assertRaises(ValueError): self.apply()

    def test_block_mismatch(self):
        self.policy["android_block_sha256"] = "6"*64
        with self.assertRaises(ValueError): self.apply()

    def test_outside_hunk_change(self):
        with self.assertRaises(ValueError):
            pair.validate_result(self.old["loom"], self.new["loom"] + b"changed tuning",
                                 self.patch, self.policy, "loom")

    def test_duplicate_context(self):
        with self.assertRaises(ValueError):
            pair.insertion(self.patch, self.old["loom"] * 2, self.policy)

    def test_unknown_schema_key(self):
        self.policy["wildcard"] = True
        with self.assertRaises(ValueError): self.apply()

    def test_duplicate_json_key(self):
        with self.assertRaises(ValueError): pair.strict_json('{"x":1,"x":2}')

    def test_receipt_separates_original_and_harness(self):
        raw = json.dumps(self.policy).encode()
        receipt = pair.receipt(self.policy, raw, "loom", "7"*40, b"helper fixture")
        self.assertEqual(receipt["source_sha"], self.heads["loom"])
        self.assertEqual(receipt["harness_sha"], "7"*40)
        self.assertNotEqual(receipt["source_sha"], receipt["harness_sha"])
        self.assertTrue(all(isinstance(value, str) for value in receipt.values()))

    def test_wrong_external_harness_fails_before_child_boundary(self):
        raw = json.dumps(self.policy).encode()
        with patch.object(pair, "git", return_value=b"8"*40+b"\n"), patch.object(
                pair, "validate_child", side_effect=AssertionError("must not reach child")):
            with self.assertRaises(ValueError):
                pair.provenance(self.root, "7"*40, raw, self.patch, b"child")

    def test_exact_apk_metro_receipts(self):
        raw = json.dumps(self.policy).encode()
        expected = pair.receipt(self.policy, raw, "loom", "7"*40, b"helper fixture")
        build = dict(source_sha=self.heads["loom"], harness_sha="7"*40)
        build.update({"android_pair_" + key: value for key, value in expected.items()})
        pair.validate_receipts(expected.copy(), build, expected, self.heads["loom"], "7"*40)
        for key in ("harness_sha", "android_pair_gpu_result_sha256",
                    "android_pair_source_sha", "android_pair_child_attestation_sha256"):
            bad = dict(build)
            bad[key] = "wrong"
            with self.assertRaises(ValueError):
                pair.validate_receipts(expected.copy(), bad, expected, self.heads["loom"], "7"*40)
        bad = dict(build, android_pair_unknown="unexpected")
        with self.assertRaises(ValueError):
            pair.validate_receipts(expected.copy(), bad, expected, self.heads["loom"], "7"*40)
        bad_receipt = dict(expected, harness_sha="8"*40)
        with self.assertRaises(ValueError):
            pair.validate_receipts(bad_receipt, build, expected, self.heads["loom"], "7"*40)

    def test_child_attestation_tamper(self):
        with self.assertRaises(ValueError):
            pair.validate_child(self.root, b"tampered", self.policy)


if __name__ == "__main__":
    unittest.main()
