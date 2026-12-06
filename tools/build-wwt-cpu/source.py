"""Export pinned WebWindows sources without changing the submodule checkout."""
from pathlib import Path
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SUBMODULE = "vendor/webwindows"
CRATES_IO_INDEX = "index.crates.io-1949cf8c6b5b557f"
UPSTREAM_REVISION = "5c845c1b45659cfb5ed00a0da5d3870025c022f3"
PROTECTED_REVISION = "7c7bc85061fdfbb5a63dd9b6e222370e16023ccb"


def fast_revision():
    return subprocess.check_output(
        ["git", "-C", str(ROOT), "rev-parse", f"HEAD:{SUBMODULE}"], text=True
    ).strip()


def export_source(revision, workspace, *paths):
    source = ROOT / SUBMODULE
    if not (source / ".git").exists():
        raise SystemExit(f"Initialize {SUBMODULE} with git submodule update --init {SUBMODULE}")

    with tempfile.TemporaryFile() as archive:
        result = subprocess.run(
            ["git", "-C", str(source), "archive", "--format=tar", revision, *paths],
            stdout=archive,
        )
        if result.returncode:
            raise SystemExit(
                f"Cannot export WebWindows {revision}. Fetch the corresponding fork branch in {SUBMODULE}."
            )
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            tar.extractall(workspace, filter="data")
