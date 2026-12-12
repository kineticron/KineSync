"""Read-only Linux x86sim prerequisite inventory. No setup, fetch or launch."""
import os
import platform
import shutil
import sys
from pathlib import Path

from evidence import Parser, artifact, digest, main, require


def drive(run, args):
    tools = {tool: shutil.which(tool) for tool in ("simbox", "vulkaninfo", "swift", "pod", "clang++")}
    nodes = [*Path("/dev/dri").glob("renderD*"), *Path("/dev").glob("nvidia[0-9]*")]
    gpu = [str(p) for p in nodes if p.is_char_device() and os.access(p, os.R_OK | os.W_OK)]
    wsl = "microsoft" in platform.release().lower() or bool(os.getenv("WSL_INTEROP"))
    run.data.update(tools=tools, gpu_nodes=gpu, wsl=wsl, free_bytes=shutil.disk_usage(run.out).free,
                    kvm_access=os.access("/dev/kvm", os.R_OK | os.W_OK),
                    assets=dict(xcode=args.xcode, runtime=args.runtime, attested=args.official_assets),
                    expected="Linux x86_64 x86sim prerequisites and operator-attested official inputs",
                    simulator="NOT_RUN")
    require(platform.system() == "Linux" and platform.machine() == "x86_64" and not wsl,
            "requires native Linux x86_64, WSL unverified")
    run.passed("assets")
    require(args.official_assets, "lawful official Apple assets must be attested by operator")
    for key, suffix in (("xcode", ".xip"), ("runtime", ".dmg")):
        path = artifact(getattr(args, key), suffix)
        run.data["assets"][key + "_sha256"] = digest(path)
    run.passed("dependencies")
    require(sys.version_info >= (3, 12) and all(tools.values()) and gpu,
            "need Python 3.12+, tool inventory and accessible GPU device")
    run.save("vulkan.txt", run.command(tools["vulkaninfo"], "--summary", raw=True))


if __name__ == "__main__":
    parser = Parser(description=__doc__)
    parser.add_argument("--xcode")
    parser.add_argument("--runtime")
    parser.add_argument("--official-assets", action="store_true")
    raise SystemExit(main(parser, ["platform", "assets", "dependencies"], drive))
