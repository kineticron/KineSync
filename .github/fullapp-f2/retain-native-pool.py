"""Retain native verifier diagnostics without changing its acceptance logic."""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys

def retain(graph, destination):
    root = graph.resolve(strict=False).parent
    seen, files, errors = set(), [], []
    def visit(path):
        try:
            path = path.resolve(strict=True)
            if not path.is_relative_to(root):
                raise ValueError("Include escapes graph root")
            if path in seen:
                return
            seen.add(path)
            data = path.read_bytes()
            relative = path.relative_to(root)
            target = destination / "graph" / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            files.append(dict(source=str(path), retained=str(target),
                              sha256=hashlib.sha256(data).hexdigest(), size=len(data)))
            text = re.sub(r"\$\n[ \t]*", "", data.decode("utf8"))
            for line in text.splitlines():
                match = re.fullmatch(r"(?:include|subninja) (.+)", line)
                if match:
                    name = match[1]
                    if "$" in name or Path(name).is_absolute():
                        errors.append(dict(path=str(path), error="Unsupported include: " + line))
                    else:
                        visit(root / name)
        except Exception as exc:
            errors.append(dict(path=str(path), error=type(exc).__name__ + ": " + str(exc)))
    visit(graph)
    return files, errors

def main():
    verifier, graph, task, variant, abi = sys.argv[1:]
    # Invoke the unchanged mandatory verifier once and expose both streams
    # before Gradle asserts its original exit status.
    result = subprocess.run([sys.executable, verifier, graph, task, variant, abi], capture_output=True)
    sys.stdout.buffer.write(result.stdout)
    sys.stdout.buffer.flush()
    sys.stderr.buffer.write(result.stderr)
    sys.stderr.buffer.flush()
    rc = result.returncode
    try:
        receipt = dict(task=task, variant=variant, abi=abi, graph=graph,
                       verifier=verifier, verifier_sha256=hashlib.sha256(Path(verifier).read_bytes()).hexdigest(),
                       verifier_returncode=rc, files=[], errors=[])
        base = Path(os.environ["KINESYNC_NATIVE_POOL_DIAGNOSTICS"])
        identity = hashlib.sha256(json.dumps([graph, task, variant, abi]).encode()).hexdigest()
        destination = base / identity
        destination.mkdir(parents=True, exist_ok=False)
        for name, data in (("stdout.log", result.stdout), ("stderr.log", result.stderr)):
            with (destination / name).open("xb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        receipt["stdout_sha256"] = hashlib.sha256(result.stdout).hexdigest()
        receipt["stderr_sha256"] = hashlib.sha256(result.stderr).hexdigest()
        receipt["files"], receipt["errors"] = retain(Path(graph), destination)
        receipt["capture_complete"] = not receipt["errors"]
        with (destination / "receipt.json").open("x") as stream:
            json.dump(receipt, stream, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        print("Native pool diagnostic receipt " + str(destination / "receipt.json"), flush=True)
        if receipt["errors"]:
            print(json.dumps(receipt["errors"]), file=sys.stderr, flush=True)
            if rc == 0:
                rc = 1
    except Exception as exc:
        print("Native pool diagnostic retention failed: " + type(exc).__name__ + ": " + str(exc),
              file=sys.stderr, flush=True)
        if rc == 0:
            rc = 1
    # A failed verifier keeps its original exit code, irrespective of retention.
    if result.returncode < 0:
        os.kill(os.getpid(), -result.returncode)
    return rc

if __name__ == "__main__":
    sys.exit(main())
