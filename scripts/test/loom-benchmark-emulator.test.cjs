const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const runner = path.resolve(__dirname, '../loom-benchmark/run.py');

test('SDK emulator diagnostics run without emulator on PATH', () => {
  const code = `import ast, os, runpy, subprocess, tempfile
from pathlib import Path
from unittest.mock import patch

ns = runpy.run_path(${JSON.stringify(runner)}, run_name="emulator_test")
# Verify production main routes both metadata captures through the tested helper.
tree = ast.parse(Path(${JSON.stringify(runner)}).read_text())
main = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "main")
for filename, argument in (("emulator-version.txt", "-version"), ("kvm.txt", "-accel-check")):
    call = next(node for node in ast.walk(main) if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name) and node.func.id == "capture"
                and isinstance(node.args[0], ast.BinOp)
                and isinstance(node.args[0].right, ast.Constant) and node.args[0].right.value == filename)
    assert isinstance(call.args[1], ast.Name) and call.args[1].id == "emulator"
    assert isinstance(call.args[2], ast.Constant) and call.args[2].value == argument

# Retain executable fixture and captured output as evidence.
directory = Path(tempfile.mkdtemp(prefix="loom-emulator-path-"))
def executable(root, status=0):
    binary = root / "emulator" / "emulator"
    binary.parent.mkdir(parents=True)
    binary.write_text('#!/bin/sh\\nprintf "%s\\\\n" "$@"\\nexit ' + str(status) + '\\n')
    binary.chmod(0o755)
    return binary

home = directory / "home sdk with spaces"
sdk_root = directory / "root sdk with spaces"
executable(home)
executable(sdk_root)
with patch.dict(os.environ, {"PATH": "/nonexistent", "ANDROID_HOME": str(home), "ANDROID_SDK_ROOT": str(sdk_root)}):
    for argument, output in (("-version", "emulator-version.txt"), ("-accel-check", "kvm.txt")):
        ns["capture"](directory / output, ns["emulator"], argument)
        assert (directory / output).read_text() == argument + "\\n"
    # Invalid HOME must still allow the SDK_ROOT configuration.
    os.environ["ANDROID_HOME"] = str(directory / "missing")
    assert ns["emulator"]("-version", capture_output=True, text=True).stdout == "-version\\n"
    os.environ["ANDROID_HOME"] = ""
    assert ns["emulator"]("-accel-check", capture_output=True, text=True).stdout == "-accel-check\\n"
    os.environ["ANDROID_SDK_ROOT"] = ""
    try:
        ns["emulator"]("-version")
    except FileNotFoundError as error:
        assert "ANDROID_HOME or ANDROID_SDK_ROOT" in str(error)
    else:
        raise AssertionError("Missing SDK must fail clearly")
    failing = directory / "failing sdk"
    executable(failing, status=37)
    os.environ["ANDROID_HOME"] = str(failing)
    try:
        ns["emulator"]("-version", capture_output=True)
    except subprocess.CalledProcessError as error:
        assert error.returncode == 37
    else:
        raise AssertionError("Diagnostic failures must not be suppressed")
print("SDK executable diagnostics passed", directory)
`;
  const result = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SDK executable diagnostics passed/);
});
