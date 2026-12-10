"""Verify the frozen December r4 handoff files and optionally pack them for PC 1."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZipFile, ZipInfo


REPORT = "pc2-december-exposure-review-20261211.json"
PRIVATE = "pc2-dl31-private-exclusions-20261211-r4.json"
UNION = "pc2-dl31-union-20261211-r4.json"
REPORT_SHA = "63c8674fcf6cf716f7e4e413cfb657d41f5e741afb09bcb6f3d49caf0784bd49"


def checked(directory, name, digest):
    data = (directory / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"SHA-256 mismatch for {name}")
    return data


def verified_files(directory):
    evidence = checked(directory, REPORT, REPORT_SHA)
    report = json.loads(evidence)
    return {
        REPORT: evidence,
        PRIVATE: checked(directory, PRIVATE, report["privateSha"]),
        UNION: checked(directory, UNION, report["registrationUnionSha256"]),
    }


def pack(files, target):
    # Pin ZIP metadata so the receiver can reproduce the archive across platforms.
    with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        staging = Path(tmp.name)
    try:
        with ZipFile(staging, "w") as archive:
            for name, data in files.items():
                entry = ZipInfo(name)
                entry.create_system = 3
                entry.external_attr = 0o100600 << 16
                archive.writestr(entry, data)
        try:
            os.link(staging, target)
        except FileExistsError:
            if target.read_bytes() != staging.read_bytes():
                raise
        return hashlib.sha256(staging.read_bytes()).hexdigest()
    finally:
        staging.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="directory containing the three frozen files")
    parser.add_argument("--zip", type=Path, help="also create a reproducible ZIP")
    args = parser.parse_args()
    files = verified_files(args.directory)
    if args.zip:
        print(pack(files, args.zip), args.zip)
    else:
        for name, data in files.items():
            print(hashlib.sha256(data).hexdigest(), name)
