"""Materialize a checksummed native executable from an installed wheel."""

from __future__ import annotations

import hashlib
import lzma
import os
import stat
import tempfile
from pathlib import Path


def materialize_packaged_executable(
    packed: Path, cache: Path, *, name: str, digest: str, max_size: int, expected_size: int | None = None,
) -> Path:
    """Verify an existing cache entry or atomically create one from wheel bytes."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = cache.lstat()
    owner = getattr(os, "getuid", None)
    if not stat.S_ISDIR(info.st_mode) or cache.resolve() != cache or (
        owner is not None and (info.st_uid != owner() or info.st_mode & 0o077)
    ):
        raise ValueError("The packaged executable cache must be a private directory")
    executable = cache / f"{digest}-{name}"

    def verified() -> bool:
        try:
            metadata = executable.lstat()
        except FileNotFoundError:
            return False
        if (
            not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1
            or not 0 < metadata.st_size <= max_size
            or expected_size is not None and metadata.st_size != expected_size
        ):
            return False
        with executable.open("rb") as opened:
            return hashlib.file_digest(opened, "sha256").hexdigest() == digest

    if verified():
        return executable
    if executable.exists() or executable.is_symlink():
        raise ValueError("The cached packaged executable failed its integrity check")
    file_descriptor, temporary_name = tempfile.mkstemp(dir=cache)
    temporary = Path(temporary_name)
    checksum, size = hashlib.sha256(), 0
    try:
        with os.fdopen(file_descriptor, "wb") as output, lzma.open(packed, "rb") as compressed:
            for chunk in iter(lambda: compressed.read(1024 * 1024), b""):
                size += len(chunk)
                if size > max_size:
                    raise ValueError("The packaged executable exceeds its size limit")
                checksum.update(chunk)
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
        if checksum.hexdigest() != digest or expected_size is not None and size != expected_size:
            raise ValueError("The packaged executable failed its integrity check")
        temporary.chmod(0o700)
        try:
            temporary.replace(executable)
        except PermissionError:
            if not verified():
                raise
    finally:
        temporary.unlink(missing_ok=True)
    return executable
