"""Check a maintainer's exact release approval before requesting a signature.

This script only reads data. It must run from the protected workflow checkout,
never from a downloaded candidate, and must never import or execute that package.
"""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

from nanobot.releases import ReleaseManifest, RuntimeReleaseManifest


def approved_bytes(path: Path, sha256: str) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 64 * 1024:
        raise ValueError("Expected a bounded, regular release manifest")
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != sha256:
        raise ValueError("Manifest differs from the maintainer-approved digest")
    return payload


def verify_manifest(path: Path, *, sha256: str, version: str,
                    source_commit: str, candidate_commit: str) -> ReleaseManifest:
    payload = approved_bytes(path, sha256)
    manifest = ReleaseManifest.model_validate_json(payload)
    if (manifest.version, manifest.source_commit, manifest.candidate_commit) != (version, source_commit, candidate_commit):
        raise ValueError("Manifest differs from the maintainer-approved release identity")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    for name in ("sha256", "version", "source-commit", "candidate-commit"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--runtime-manifest", type=Path)
    parser.add_argument("--runtime-sha256")
    args = parser.parse_args()
    if (args.runtime_manifest is None) != (args.runtime_sha256 is None):
        parser.error("Supply both optional TypeScript manifest inputs together")
    manifest = verify_manifest(args.manifest, sha256=args.sha256, version=args.version,
                               source_commit=args.source_commit, candidate_commit=args.candidate_commit)
    if args.runtime_manifest is not None:
        extension = RuntimeReleaseManifest.model_validate_json(approved_bytes(args.runtime_manifest, args.runtime_sha256))
        extension.verify_base(approved_bytes(args.manifest, args.sha256), manifest)
    print(f"Verified exact approval for {manifest.version}; no candidate code was executed")


if __name__ == "__main__":
    main()
