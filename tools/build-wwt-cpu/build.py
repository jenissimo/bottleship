"""Rebuild the pinned i386 compiler and verify its upstream Wine reference."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from source import CRATES_IO_INDEX, UPSTREAM_REVISION, export_source, pinned_revision, std_source

RUST_HOST = "x86_64-unknown-linux-gnu"
RUST_COMMIT = "b940084d7eb6a299eb4bfeb8e34901bc051e7ac4"
WINE_PROVIDER_SHA256 = "95f8ad6ee983acd0f7f466f25ebe71be3965da796d47befbc44b1cf56e958f42"
CI_REGISTRY = f"/home/runner/.cargo/registry/src/{CRATES_IO_INDEX}"


def sha256(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory to write the compiler to")
    parser.add_argument("--threads", action="store_true",
                        help="build wwt_abi11_threads.wasm, the same source for several threads, instead of wwt_abi11.wasm")
    parser.add_argument("--offline", action="store_true", help="use the local Cargo cache")
    parser.add_argument("--vendor", type=Path, help="use an existing cargo-vendor directory")
    args = parser.parse_args()

    toolchain = subprocess.check_output(["rustc", "-vV"], text=True)
    required = {f"host: {RUST_HOST}", "release: 1.99.0", f"commit-hash: {RUST_COMMIT}"}
    if not required.issubset(toolchain.splitlines()):
        parser.error("select Rust 1.99.0 for x86_64 Linux before building")
    print(toolchain.rstrip(), flush=True)

    vendor = args.vendor.resolve() if args.vendor else None
    cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
    registry = vendor or cargo_home / "registry/src" / CRATES_IO_INDEX
    std, std_name = std_source()
    env = dict(os.environ, CARGO_INCREMENTAL="0")
    flags = [f"--remap-path-prefix={registry}={CI_REGISTRY}", f"--remap-path-prefix={std}={std_name}"]
    command = ["cargo", "build", "--locked", "--target", "wasm32-unknown-unknown", "--profile", "release-wasm", "-p", "wwt-wasm"]
    if args.threads:
        # Rust ships std for Wasm without atomics, so this build compiles std too. Both the
        # feature and build-std are unstable: RUSTC_BOOTSTRAP makes the pinned release accept them.
        if not (std / "library/Cargo.lock").exists():
            parser.error("--threads needs the source of std: rustup component add rust-src")
        env["RUSTC_BOOTSTRAP"] = "1"
        flags.append("-Ctarget-feature=+atomics")
        command += ["-Zbuild-std=std,panic_abort"]
    else:
        command += ["-p", "wwt-heap", "-p", "wwt-strings"]
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(flags)
    if args.offline or vendor:
        command.append("--offline")
    if vendor:
        command.extend(["--config", 'source.crates-io.replace-with="bottleship-vendor"',
                        "--config", f"source.bottleship-vendor.directory={json.dumps(vendor.as_posix())}"])

    with tempfile.TemporaryDirectory(prefix="bottleship-abi11-") as tmp:
        target_root = Path(os.environ.get("CARGO_TARGET_DIR", Path(tmp) / "target")).resolve()

        def build(revision, variant):
            workspace = Path(tmp) / variant / f"WebWindows-{UPSTREAM_REVISION}"
            export_source(revision, workspace)
            target = target_root / variant
            subprocess.run([*command, "--target-dir", str(target)], cwd=workspace, env=env, check=True)
            return target / "wasm32-unknown-unknown/release-wasm/wwt_wasm.wasm"

        if not args.threads:
            original = sha256(build(UPSTREAM_REVISION, "wine-reference"))
            print(f"WebWindows + Wine reference SHA-256 {original}", flush=True)
            if original != WINE_PROVIDER_SHA256:
                parser.error(f"clean compiler differs from the Wine reference ({WINE_PROVIDER_SHA256})")

        artifact = build(pinned_revision(), "bottleship-threads" if args.threads else "bottleship")
        args.output.mkdir(parents=True, exist_ok=True)
        dest = args.output / ("wwt_abi11_threads.wasm" if args.threads else "wwt_abi11.wasm")
        shutil.copyfile(artifact, dest)
        print(f"BottleShip compiler SHA-256 {sha256(dest)}  {dest}", flush=True)


if __name__ == "__main__":
    main()
