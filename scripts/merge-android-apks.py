#!/usr/bin/env python3
"""Merge single-ABI Android APKs into one validated unsigned APK."""

from __future__ import annotations

import argparse
import hashlib
import os
import struct
import sys
import zipfile
from pathlib import Path

# (EI_CLASS, EI_DATA, e_machine): little-endian ELF constants for Android ABIs.
ELF_EXPECTATIONS = {
    "armeabi-v7a": (1, 1, 40),   # ELFCLASS32, ELFDATA2LSB, EM_ARM
    "arm64-v8a": (2, 1, 183),    # ELFCLASS64, ELFDATA2LSB, EM_AARCH64
    "x86": (1, 1, 3),            # ELFCLASS32, ELFDATA2LSB, EM_386
    "x86_64": (2, 1, 62),        # ELFCLASS64, ELFDATA2LSB, EM_X86_64
}

REQUIRED_LIBS = (
    "libkinesync_rust_lyrics.so",
    "libreactnative.so",
    "libhermesvm.so",
)


def is_signature_entry(name: str) -> bool:
    """Return True for JAR signature files in top-level META-INF/."""
    upper = name.upper()
    if not upper.startswith("META-INF/"):
        return False
    relative = upper[len("META-INF/"):]
    if "/" in relative:
        return False
    if relative == "MANIFEST.MF" or relative.startswith("SIG-"):
        return True
    return relative.endswith((".SF", ".RSA", ".DSA", ".EC"))


def verify_elf(abi: str, lib_name: str, data: bytes) -> None:
    expected = ELF_EXPECTATIONS[abi]
    if len(data) < 20 or data[:4] != b"\x7fELF":
        raise ValueError(f"{abi}/{lib_name}: invalid ELF header")
    ei_class, ei_data = data[4], data[5]
    (e_machine,) = struct.unpack_from("<H", data, 18)
    actual = (ei_class, ei_data, e_machine)
    if actual != expected:
        raise ValueError(
            f"{abi}/{lib_name}: ELF mismatch {actual} != expected {expected}"
        )


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def clone_zip_info(src: zipfile.ZipInfo) -> zipfile.ZipInfo:
    dst = zipfile.ZipInfo(filename=src.filename, date_time=src.date_time)
    dst.compress_type = src.compress_type
    dst.external_attr = src.external_attr
    dst.create_system = src.create_system
    dst.internal_attr = src.internal_attr
    # Clear bit 3 (data descriptor) because zipfile writes exact header sizes.
    dst.flag_bits = src.flag_bits & ~0x08
    return dst


def inspect_apk(
    abi: str, apk_path: Path
) -> tuple[dict[str, zipfile.ZipInfo], dict[str, str], dict[str, int]]:
    if not apk_path.is_file() or apk_path.stat().st_size == 0:
        raise ValueError(f"Missing or empty APK for {abi}: {apk_path}")
    libs: dict[str, zipfile.ZipInfo] = {}
    compress_types: dict[str, int] = {}
    shared: dict[str, str] = {}
    with zipfile.ZipFile(apk_path, "r") as zf:
        for info in zf.infolist():
            name = info.filename
            if name.endswith("/") or is_signature_entry(name):
                continue
            if name.startswith("lib/"):
                parts = name.split("/")
                if len(parts) != 3 or parts[1] != abi or not parts[2].endswith(".so"):
                    raise ValueError(f"{abi}: unexpected native entry {name}")
                lib_name = parts[2]
                if lib_name in libs:
                    raise ValueError(f"{abi}: duplicate native entry {name}")
                verify_elf(abi, lib_name, zf.read(info))
                libs[lib_name] = info
                compress_types[lib_name] = info.compress_type
            else:
                if name in shared:
                    raise ValueError(f"{abi}: duplicate shared entry {name}")
                shared[name] = sha256_bytes(zf.read(info))
    missing_required = [name for name in REQUIRED_LIBS if name not in libs]
    if missing_required:
        raise ValueError(
            f"{abi}: missing required native libraries: {', '.join(missing_required)}"
        )
    return libs, shared, compress_types


def merge_apks(primary_abi: str, abis: list[str], input_dir: Path, output_path: Path) -> dict[str, object]:
    if not abis:
        raise ValueError("At least one ABI is required")
    if len(set(abis)) != len(abis):
        raise ValueError(f"Duplicate ABI in list: {abis}")
    for abi in abis:
        if abi not in ELF_EXPECTATIONS:
            raise ValueError(f"Unsupported Android ABI: {abi}")
    if primary_abi not in abis:
        raise ValueError(f"Primary ABI {primary_abi} is not in ABI list {abis}")

    apk_paths = {abi: input_dir / f"KineSync-Android-{abi}.apk" for abi in abis}
    metadata: dict[str, tuple[dict[str, zipfile.ZipInfo], dict[str, str], dict[str, int]]] = {}
    for abi in abis:
        metadata[abi] = inspect_apk(abi, apk_paths[abi])

    primary_libs, primary_shared, primary_compress = metadata[primary_abi]
    expected_lib_names = sorted(primary_libs.keys())
    expected_shared_names = sorted(primary_shared.keys())
    compress_values = set(primary_compress.values())
    if len(compress_values) != 1:
        raise ValueError(
            f"{primary_abi}: mixed native library compression modes: {compress_values}"
        )
    native_compress_type = next(iter(compress_values))
    if native_compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise ValueError(
            f"{primary_abi}: unsupported native library compress_type {native_compress_type}"
        )

    for abi in abis:
        libs, shared, compress_types = metadata[abi]
        actual_lib_names = sorted(libs.keys())
        if actual_lib_names != expected_lib_names:
            missing = sorted(set(expected_lib_names) - set(actual_lib_names))
            extra = sorted(set(actual_lib_names) - set(expected_lib_names))
            raise ValueError(
                f"{abi}: native library mismatch (missing={missing}, extra={extra})"
            )
        if compress_types != primary_compress:
            raise ValueError(
                f"{abi}: native library compression mismatch with {primary_abi}"
            )
        actual_shared_names = sorted(shared.keys())
        if actual_shared_names != expected_shared_names:
            missing = sorted(set(expected_shared_names) - set(actual_shared_names))
            extra = sorted(set(actual_shared_names) - set(expected_shared_names))
            raise ValueError(
                f"{abi}: shared entry mismatch with {primary_abi} "
                f"(missing={missing}, extra={extra})"
            )
        differing = [
            name for name in expected_shared_names
            if shared[name] != primary_shared[name]
        ]
        if differing:
            raise ValueError(
                f"{abi}: shared entry content differs from {primary_abi}: "
                f"{', '.join(differing)}"
            )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_name(output_path.name + ".tmp")
    written: set[str] = set()
    try:
        with zipfile.ZipFile(tmp_path, "w") as out_zf:
            with zipfile.ZipFile(apk_paths[primary_abi], "r") as primary_zf:
                for info in primary_zf.infolist():
                    name = info.filename
                    if name.endswith("/") or name.startswith("lib/") or is_signature_entry(name):
                        continue
                    if name in written:
                        raise ValueError(f"Duplicate entry in primary APK: {name}")
                    out_zf.writestr(clone_zip_info(info), primary_zf.read(info))
                    written.add(name)

            for abi in sorted(abis):
                libs = metadata[abi][0]
                with zipfile.ZipFile(apk_paths[abi], "r") as abi_zf:
                    for lib_name in expected_lib_names:
                        info = libs[lib_name]
                        if info.filename in written:
                            raise ValueError(f"Duplicate merged entry: {info.filename}")
                        out_zf.writestr(clone_zip_info(info), abi_zf.read(info))
                        written.add(info.filename)
        os.replace(tmp_path, output_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()

    return {
        "abis": sorted(abis),
        "primary_abi": primary_abi,
        "lib_count_per_abi": len(expected_lib_names),
        "shared_entry_count": len(expected_shared_names),
        "native_libs_stored": native_compress_type == zipfile.ZIP_STORED,
        "has_bundle": "assets/index.android.bundle" in primary_shared,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primary-abi", required=True)
    parser.add_argument("--abis", required=True, help="Comma-separated ABI list")
    parser.add_argument("--input-dir", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--metadata-out", type=Path)
    args = parser.parse_args(argv)

    abis = [item.strip() for item in args.abis.split(",") if item.strip()]
    summary = merge_apks(args.primary_abi.strip(), abis, args.input_dir, args.output)
    stored_str = "true" if summary["native_libs_stored"] else "false"
    if args.metadata_out is not None:
        args.metadata_out.parent.mkdir(parents=True, exist_ok=True)
        args.metadata_out.write_text(
            f"NATIVE_LIBS_STORED={stored_str}\n", encoding="utf-8"
        )
    print(
        f"Merged {len(abis)} ABI(s) ({','.join(summary['abis'])}) with "
        f"{summary['lib_count_per_abi']} verified libs per ABI and "
        f"{summary['shared_entry_count']} identical shared entries "
        f"(native_libs_stored={stored_str}, has_bundle={summary['has_bundle']})"
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
