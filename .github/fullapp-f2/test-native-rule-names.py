"""Offline subprocess regressions for the fail-closed native pool verifier."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

VERIFIER = Path(__file__).with_name("verify-native-pools.py")
ROOT = Path(tempfile.mkdtemp(prefix="native-rule-tests-", dir=os.environ.get("NATIVE_RULE_TEST_OUTPUT", "/tmp")))
NAME = "CXX_COMPILER__llvh-tblgen_unscanned_Release"

def graph(name=NAME):
    return ("pool kinesync_native\n  depth = 1\n"
            "rule " + name + "\n  command = never-execute\n"
            "rule CXX_LINKER__hermes-jsi_Release\n  command = never-execute\n"
            "build object: " + name + " source\n  pool = kinesync_native\n"
            "build binary: CXX_LINKER__hermes-jsi_Release object\n  pool = kinesync_native\n")

class Rules(unittest.TestCase):
    def run_case(self, text, error=None, extra=None):
        folder = Path(tempfile.mkdtemp(prefix="case-", dir=ROOT))
        (folder / "build.ninja").write_text(text)
        for name, data in (extra or {}).items():
            file = folder / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(data)
        result = subprocess.run([sys.executable, "-B", str(VERIFIER), str(folder / "build.ninja"),
                                 "test-task", "debug", "x86_64"], capture_output=True, text=True)
        (folder / "stdout.log").write_text(result.stdout)
        (folder / "stderr.log").write_text(result.stderr)
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["pooled_compile_edges"], 1)
            self.assertEqual(data["pooled_link_edges"], 1)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
    def test_real_hyphenated_name(self):
        self.run_case(graph())
    def test_ninja_identifier_characters(self):
        for name in ["CXX_COMPILER__a.b-0", "9-CXX_COMPILER", ".CXX_COMPILER"]:
            with self.subTest(name=name):
                self.run_case(graph(name))
    def test_duplicate_real_name(self):
        self.run_case(graph() + "rule " + NAME + "\n  command = never-execute\n",
                      "Duplicate or unsupported Ninja rule")
    def test_invalid_rule_declarations(self):
        for name in ["", "bad/name", "bad:name", "bad+name", "bad name", "bad$name", "é"]:
            with self.subTest(name=name):
                self.run_case(graph(name), "Duplicate or unsupported Ninja rule")
    def test_invalid_edge_names(self):
        for name in ["bad/name", "bad:name", "bad+name", "bad$name"]:
            with self.subTest(name=name):
                self.run_case(graph().replace("build object: " + NAME, "build object: " + name),
                              "Unsupported Ninja edge")
    def test_undefined_rule(self):
        self.run_case(graph().replace("build object: " + NAME, "build object: unknown-name"),
                      "Undefined Ninja rule")
    def test_unpooled_edge(self):
        self.run_case(graph().replace("  pool = kinesync_native\n", "", 1),
                      "Unpooled compile/link edge")
    def test_conflicting_rule_pool(self):
        self.run_case(graph().replace("rule " + NAME + "\n", "rule " + NAME + "\n  pool = console\n"),
                      "Conflicting rule pool")
    def test_width_two(self):
        self.run_case(graph().replace("depth = 1", "depth = 2"), "Missing exact shared width-one pool")
    def test_missing_link(self):
        self.run_case(graph().replace("CXX_LINKER__hermes-jsi_Release", "custom-name"),
                      "Require separate compile and link coverage")
    def test_missing_compile(self):
        self.run_case(graph("custom-name"), "Require separate compile and link coverage")
    def test_duplicate_binding(self):
        self.run_case(graph().replace("  depth = 1", "  depth = 1\n  depth = 1"),
                      "Duplicate Ninja binding")
    def test_unsupported_statement(self):
        self.run_case(graph() + "mystery statement\n", "Unsupported Ninja statement")
    def test_global_scheduling(self):
        self.run_case(graph() + "pool = console\n", "Duplicate or unsupported Ninja pool")
    def test_absolute_include(self):
        self.run_case(graph() + "include /etc/passwd\n", "Unsupported Ninja include")
    def test_variable_include(self):
        self.run_case(graph() + "include $other\n", "Unsupported Ninja include")
    def test_cyclic_include(self):
        self.run_case(graph() + "include build.ninja\n", "Escaping, cyclic or duplicate Ninja include")
    def test_duplicate_include(self):
        self.run_case(graph() + "include extra.ninja\ninclude extra.ninja\n",
                      "Escaping, cyclic or duplicate Ninja include", {"extra.ninja": "# empty\n"})
    def test_escape_include(self):
        outside = ROOT / "outside.ninja"
        outside.write_text("# never read\n")
        self.run_case(graph() + "include ../outside.ninja\n", "Escaping, cyclic or duplicate Ninja include")
    def test_unsupported_binding(self):
        self.run_case(graph().replace("  depth = 1", "  invalid binding"), "Unsupported Ninja binding")

if __name__ == "__main__":
    print("Retained test fixtures at", ROOT, flush=True)
    unittest.main()
