"""Rebuild the protected CPU-only compiler from the pinned WebWindows source."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from source import CRATES_IO_INDEX, PROTECTED_REVISION, export_source, std_source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory passed to BS_WWT_PROVIDER_DIR")
    parser.add_argument("--offline", action="store_true", help="use the local Cargo cache")
    parser.add_argument("--vendor", type=Path, help="use an existing cargo-vendor directory")
    args = parser.parse_args()
    output = args.output.resolve()
    with tempfile.TemporaryDirectory(prefix="bottleship-wwt-") as temp:
        workspace = Path(temp)
        export_source(PROTECTED_REVISION, workspace, "Cargo.toml", "Cargo.lock", "crates/wwt", "crates/wwt-wasm")
        target = Path(os.environ.get("CARGO_TARGET_DIR", workspace / "target")).resolve()
        command = ["cargo", "build", "--locked", "-p", "wwt-wasm", "--target", "wasm32-unknown-unknown",
                   "--profile", "release-wasm", "--target-dir", str(target)]
        if args.offline or args.vendor:
            command.append("--offline")
        vendor = args.vendor.resolve() if args.vendor else None
        if vendor:
            command += ["--config", 'source.crates-io.replace-with="bottleship-vendor"',
                       "--config", f"source.bottleship-vendor.directory={json.dumps(vendor.as_posix())}"]
        # Dependency paths end up in panic messages. Keep the local Cargo home out of the artifact.
        cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
        registry = vendor or cargo_home / "registry/src" / CRATES_IO_INDEX
        std, std_name = std_source()
        env = dict(os.environ, CARGO_ENCODED_RUSTFLAGS="\x1f".join([
            f"--remap-path-prefix={registry}=/cargo/registry", f"--remap-path-prefix={std}={std_name}"]))
        subprocess.run(command, cwd=workspace, env=env, check=True)
        output.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(target / "wasm32-unknown-unknown/release-wasm/wwt_wasm.wasm", output / "wwt_wasm.wasm")


if __name__ == "__main__":
    main()
