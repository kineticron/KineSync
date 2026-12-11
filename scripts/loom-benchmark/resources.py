#!/usr/bin/env python3
"""Stream bounded build resource samples without recording process arguments."""
import argparse
from datetime import datetime, timezone
from pathlib import Path
import subprocess
import time


def snapshot(workspace):
    lines = ["RESOURCE_SAMPLE " + datetime.now(timezone.utc).isoformat()]
    commands = [
        ["free", "-m"],
        ["df", "-h", workspace],
        ["ps", "-eo", "pid,ppid,comm,rss", "--sort=-rss"],
    ]
    for command in commands:
        lines.append("$ " + " ".join(command))
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=5)
            output = result.stdout.splitlines()
            if command[0] == "ps":
                output = output[:16]
            lines.extend(output)
            if result.returncode:
                lines.append("resource command exit " + str(result.returncode))
        except (OSError, subprocess.TimeoutExpired) as error:
            lines.append("resource command unavailable " + type(error).__name__)
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("log")
    parser.add_argument("workspace")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    with Path(args.log).open("a", buffering=1) as log:
        while True:
            text = snapshot(args.workspace)
            print(text, end="", flush=True)
            log.write(text)
            if args.once:
                return
            time.sleep(15)


if __name__ == "__main__":
    main()
