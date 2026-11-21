"""Run the archive scanner against available local counterparts. Old-PC hash binding is separate."""
import base64
import hashlib
from importlib import metadata
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
E = ROOT / "docs/evidence"
FIRST = "17a03214abd2067d08f9d8f07b904039442714cb"
PACKAGE = E / "wallachia-archives-windows.zip"


def digest(path):
    digest_value = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            digest_value.update(block)
    return digest_value.hexdigest()


def inventory():
    raw = subprocess.check_output(["git", "show", FIRST + ":docs/evidence/wallachia-folder-result.json"], cwd=ROOT)
    if hashlib.sha256(raw).hexdigest() != "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f":
        raise ValueError("original report hash")
    return [p.removeprefix("dotaanalitic/") for p in json.loads(raw)["archivesForReview"]]


def counterparts():
    site = ROOT / ".venv/Lib/site-packages"
    records = {}
    for dist in metadata.distributions(path=[str(site)]):
        for f in dist.files or ():
            if str(f).endswith(".gz") and f.hash and f.hash.mode == "sha256":
                records[str(f)] = base64.urlsafe_b64decode(f.hash.value + "==").hex()
    evidence = E.relative_to(ROOT).as_posix()
    aliases = {
        "s3-09-wallachia-old-pc.zip": E / "s3-09-wallachia-old-pc.zip",
        ".tools/postgresql.zip": ROOT / ".tools/downloads/postgresql-16.15-5-windows-x64-binaries.zip",
        ".tools/backups/current-20261118T233000Z.rar": ROOT / "current-20261118T233000Z.rar",
        ".tools/backups/restore-b126108d7cb7de3094f5e001.7z": ROOT / "restore-b126108d7cb7de3094f5e001.7z",
    }
    for prefix in ("restore-current-20261118T233000Z", "restore-import-b12"):
        for p in (ROOT / ".tools" / prefix).glob("*/*.dump"):
            aliases[".tools/backups/" + p.parent.name + "/" + p.name] = p
    results = {}
    for p in inventory():
        path = aliases.get(p, ROOT / p)
        kind = "local_copy"
        if p.startswith((".tools/uv-cache/", ".tools/pdf-read-deps/")):
            name = "/".join(p.split("/")[4 if p.startswith(".tools/uv-cache/") else 2:])
            path = site / name
            if not path.is_file():
                continue
            if digest(path) != records.get(name):
                raise ValueError("installed distribution RECORD mismatch: " + name)
            kind = "installed_package_record"
        elif path.parent == E:
            git_path = evidence + "/" + path.name
            blob = subprocess.check_output(["git", "show", "afc88fb:" + git_path], cwd=ROOT)
            if hashlib.sha256(blob).hexdigest() != digest(path):
                raise ValueError("committed project file mismatch")
            kind = "git_blob"
        if path.is_file():
            results[p] = (kind, path)
    return results


def run():
    refs = counterparts()
    with tempfile.TemporaryDirectory(dir=ROOT / ".tools") as tmp:
        stage = Path(tmp)
        for name, (_, path) in refs.items():
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            os.link(path, dest)
        with ZipFile(PACKAGE) as z:
            if z.namelist() != ["WallachiaArchives.exe"]:
                raise ValueError("unexpected program")
            z.extractall(stage)
        env = dict(os.environ, PATH=str(ROOT / ".tools/pgsql/bin") + os.pathsep + os.environ["PATH"])
        subprocess.run([stage / "WallachiaArchives.exe", stage, stage], env=env, check=True, stdout=subprocess.DEVNULL)
        scanned = json.loads((stage / "wallachia-archives-result.json").read_bytes())
    if {r["path"] for r in scanned["hits"]} != set(refs):
        raise ValueError("local coverage")
    if any(r["path"] in refs for r in scanned["unread"]):
        raise ValueError("failed local dump screening")
    for row in scanned["hits"]:
        kind, source = refs[row["path"]]
        row["localEvidence"] = kind
        if row["sha256"] != digest(source):
            raise ValueError("local binding mismatch")
    return {"format": "wallachia-local-archive-counterparts-v1", "firstReportCommit": FIRST,
            "oldPcHashesVerified": False, "registered": False, "targetSeriesScored": 0,
            "pathCount": len(inventory()), "counterparts": scanned["hits"], "dumpProfiles": scanned["dumpProfiles"],
            "withoutCounterpart": sorted(set(inventory()) - set(refs))}


def compare(old, local):
    paths = set(inventory())
    if (old["format"] != "wallachia-archived-files-v1" or old["globalInventoryComplete"] is not False or
            old["manifestSha256"] != "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b"):
        raise ValueError("archive report lineage")
    hashed = {r["path"]: r for r in old["hits"]}
    unread = {r["path"] for r in old["unread"]}
    if len(hashed) != len(old["hits"]) or len(unread) != len(old["unread"]) or set(hashed) | unread != paths:
        raise ValueError("missing or repeated archive")
    refs = {r["path"]: r for r in local["counterparts"]}
    identical = []
    for path, hit in hashed.items():
        if not re.fullmatch("[a-f0-9]{64}", hit["sha256"]) or type(hit["bytes"]) is not int or hit["bytes"] < 0:
            raise ValueError("invalid archive identity")
        ref = refs.get(path)
        if ref and all(hit[k] == ref[k] for k in ("sha256", "bytes")):
            identical.append(path)
    dumps = {p: h["sha256"] for p, h in hashed.items() if p.endswith(".dump")}
    profiles = old["dumpProfiles"]
    if set(profiles) - set(dumps.values()) or any(p not in unread and sha not in profiles for p, sha in dumps.items()):
        raise ValueError("unaccounted dump result")
    for sha in set(profiles) & set(local["dumpProfiles"]):
        if profiles[sha] != local["dumpProfiles"][sha]:
            raise ValueError("same dump produced different findings")
    return {"shaMatchedLocal": sorted(identical), "otherArchivePaths": sorted(paths - set(identical)),
            "unread": sorted(unread), "newDumpProfilesForReview": sorted(set(profiles) - set(local["dumpProfiles"])),
            "registered": False, "globalInventoryComplete": False}


if __name__ == "__main__":
    if len(sys.argv) == 1:
        result = run()
    elif len(sys.argv) == 2:
        result = compare(json.loads(Path(sys.argv[1]).read_bytes()),
                         json.loads((E / "s3-09-wallachia-archive-counterparts.json").read_bytes()))
    else:
        sys.exit("Usage: wallachia_archive_local.py [wallachia-archives-result.json]")
    print(json.dumps(result, indent=2, ensure_ascii=True))
