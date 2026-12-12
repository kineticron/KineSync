"""Shared local evidence writer. One new directory per invocation."""
import argparse
import hashlib
import json
import platform
import struct
import subprocess
import zlib
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class Blocked(Exception):
    """A required input or capability could not be established."""


def require(condition, message):
    if not condition:
        raise Blocked(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def artifact(value, suffix):
    path = Path(value or "")
    require(path.is_absolute() and path.suffix.lower() == suffix and
            path.is_file() and path.stat().st_size, f"need absolute nonempty {suffix} file: {path}")
    resolved = path.resolve(strict=True)
    require(resolved.suffix.lower() == suffix, "unexpected resolved file type")
    return resolved


def stamp():
    return datetime.now(timezone.utc).isoformat()


def png_size(data):
    """Check 8-bit RGB(A) PNG framing, CRCs and bounded scanlines."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("invalid PNG signature")
    pos, compressed = 8, bytearray()
    while pos + 12 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, pos)
        end = pos + 8 + size
        payload = data[pos + 8:end]
        if end + 4 > len(data) or zlib.crc32(data[pos + 4:end]) != int.from_bytes(data[end:end+4], "big"):
            raise ValueError("invalid PNG chunk")
        if pos == 8:
            if kind != b"IHDR" or size != 13:
                raise ValueError("missing PNG header")
            w, h, depth, color, comp, filt, interlace = struct.unpack(">IIBBBBB", payload)
            if not (0 < w <= 8192 and 0 < h <= 8192 and w*h <= 16777216 and
                    depth == 8 and color in (2, 6) and comp == filt == interlace == 0):
                raise ValueError("unsupported PNG geometry or format")
            stride = 1 + w * (4 if color == 6 else 3)
        elif kind == b"IDAT":
            compressed.extend(payload)
        elif kind == b"IEND" and size == 0 and end + 4 == len(data):
            decoder = zlib.decompressobj()
            rows = decoder.decompress(compressed, h * stride + 1)
            if (decoder.eof and not decoder.unused_data and len(rows) == h * stride
                    and all(value <= 4 for value in rows[::stride])):
                return w, h
            break
        elif not kind[0] & 32:
            raise ValueError("unexpected critical PNG chunk")
        pos = end + 4
    raise ValueError("incomplete PNG")


class Run:
    def __init__(self, out, steps):
        self.out = Path(out)
        require(self.out.is_absolute() and ".." not in self.out.parts and
                self.out.parent.is_dir(), "use a new absolute directory under an existing parent")
        self.out.mkdir(mode=0o700)
        self.data = dict(start=stamp(), host=platform.platform(), machine=platform.machine(),
                         python=platform.python_version(), argv=sys.argv,
                         steps={key: "NOT_RUN" for key in steps}, commands=[], artifacts={})
        self.step = steps[0]

    def save(self, name, content):
        if Path(name).name != name or ":" in name or name in ("", ".", ".."):
            raise ValueError("unsafe artifact name")
        path = self.out / name
        with path.open("xb") as stream:
            stream.write(content)
        self.data["artifacts"][name] = digest(path)

    def json(self, name, value):
        self.save(name, (json.dumps(value, indent=2, allow_nan=False) + "\n").encode())

    def command(self, *args, timeout=20, raw=False):
        argv = list(map(str, args))
        entry = dict(argv=argv, start=stamp(), timeout=timeout, status="FAIL")
        self.data["commands"].append(entry)
        try:
            result = subprocess.run(argv, cwd=ROOT, timeout=timeout, capture_output=True,
                                    stdin=subprocess.DEVNULL, check=True)
        except subprocess.CalledProcessError as exc:
            entry.update(code=exc.returncode, stderr=(exc.stderr or b"")[-2048:].decode(errors="replace"))
            if not raw:
                entry["stdout"] = (exc.stdout or b"")[-2048:].decode(errors="replace")
            raise
        finally:
            entry["end"] = stamp()
        entry.update(status="PASS", code=result.returncode)
        return result.stdout if raw else result.stdout.decode(errors="replace").strip()

    def passed(self, following=None):
        self.data["steps"][self.step] = "PASS"
        if following:
            self.step = following

    def execute(self, action):
        try:
            action()
            self.passed()
            status = "PASS"
        except (Exception, KeyboardInterrupt) as exc:
            status = "BLOCKED" if isinstance(exc, (Blocked, FileNotFoundError)) else "FAIL"
            self.data["steps"][self.step] = status
            self.data["error"] = f"{type(exc).__name__}: {exc}"
        self.data.update(end=stamp(), status=status)
        self.json("evidence.json", self.data)
        return status


def main(parser, steps, drive):
    parser.add_argument("--out", required=True, help="fresh absolute directory")
    args = parser.parse_args()
    try:
        run = Run(args.out, ["source", *steps])

        def action():
            run.data["revision"] = run.command("git", "rev-parse", "HEAD")
            run.data["dirty"] = bool(run.command("git", "status", "--porcelain"))
            run.passed(steps[0])
            drive(run, args)

        status = run.execute(action)
        print(json.dumps(dict(status=status, evidence=str(run.out / "evidence.json"))))
        return {"PASS": 0, "FAIL": 1, "BLOCKED": 2}[status]
    except (OSError, Blocked) as exc:
        print(json.dumps(dict(status="BLOCKED", error=str(exc))), file=sys.stderr)
        return 2


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, json.dumps(dict(status="BLOCKED", error=message)) + "\n")
