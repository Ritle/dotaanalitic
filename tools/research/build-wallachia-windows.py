"""Build the standalone Windows scanner, embedding the existing checked ID manifest."""
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile

from wallachia_receipt_review import receipt_plan

source = Path(__file__).with_name("WallachiaScan.cs").resolve()
evidence = source.parents[2] / "docs/evidence"
compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319/csc.exe"
fields = sys.argv[1:] == ["--fields"]
receipts = sys.argv[1:] == ["--receipts"]
archives = sys.argv[1:] == ["--archives"]
four = sys.argv[1:] == ["--four-editions"]
four_fields = sys.argv[1:] == ["--four-edition-fields"]
four_dumps = sys.argv[1:] == ["--four-edition-dumps"]
assert fields or receipts or archives or four or four_fields or four_dumps or not sys.argv[1:]
if four or four_fields or four_dumps:
    from four_edition_archive import targets, NAMES
    manifest = json.dumps(targets(), sort_keys=True, separators=(",", ":")).encode()
else:
    with ZipFile(evidence / "s3-09-wallachia-old-pc.zip") as old:
        manifest = old.read("wallachia-archive-targets.json")
    assert hashlib.sha256(manifest).hexdigest() == "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b"
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    (folder / "targets.json").write_bytes(manifest)
    flags = []
    if four_fields:
        from four_edition_return import COMMIT, RETURN_SHA as RETURN_DIGEST, review
        result = review()
        incoming = subprocess.check_output(["git","-C",source.parents[2]/".tools/four-edition-transfer","show",
                                            COMMIT+":docs/evidence/four-edition-bo3-result.json"])
        assert hashlib.sha256(incoming).hexdigest()==RETURN_DIGEST
        first = json.loads(incoming)
        proven = {v["sha256"] for v in result["reproducedPlans"].values()}
        rows = []
        for hit in first["hits"]+first["unread"]:
            path = hit["path"]
            assert path.startswith(".tools/") and all(p not in ("",".","..") and ":" not in p and "\\" not in p for p in path.split("/"))
            if (hit.get("sha256") in proven or path.endswith(".dump") or
                    "/outcomes/map-" in path or path.endswith("/pdist-seuclidean-ml-iris.txt")):
                continue
            expected = {n for k in ["maps","openDotaSeries","pandaScoreMeetings"] for n in hit.get(k,[])}
            expected.update("season-"+n for n in hit.get("editionNames",[]))
            rows.append({"path":path,"sha256":hit.get("sha256"),"expected":sorted(expected)})
        assert set(result["unresolvedNumberFiles"]) <= {r["path"] for r in rows}
        (folder/"sources.json").write_text(json.dumps(rows),encoding="utf8")
    if fields:
        incoming = subprocess.check_output(["git", "show", "17a03214abd2067d08f9d8f07b904039442714cb:docs/evidence/wallachia-folder-result.json"], cwd=evidence)
        assert hashlib.sha256(incoming).hexdigest() == "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f"
        report = json.loads(incoming)
        rows = []
        for hit in [*report["hits"], *report["unread"]]:
            parts = hit["path"].split("/")
            assert parts[0] == "dotaanalitic" and not any(p in ("", ".", "..") or ":" in p or "\\" in p for p in parts)
            path = "/".join(parts[1:])
            if path.startswith((".tools/uv-cache/", ".tools/s309-wallachia-old-pc/")):
                continue
            expect = {n for k in ["maps", "openDotaSeries", "pandaScoreMeetings"] for n in hit.get(k, [])}
            expect.update("season-" + n for n in hit.get("editionNames", []))
            rows.append({"path": path, "sha256": hit.get("sha256"), "expected": sorted(expect)})
        assert len(rows) == len({r["path"] for r in rows}) == 85
        (folder / "sources.json").write_text(json.dumps(rows), encoding="utf-8")
        flags = ["/define:FIELD_REVIEW", "/resource:sources.json,sources.json",
                 "/reference:System.Runtime.Serialization.dll", source.with_name("WallachiaFields.cs")]
    if receipts:
        plan = receipt_plan(evidence)
        (folder / "receipts.json").write_text(json.dumps(plan), encoding="utf-8")
        flags = ["/define:RECEIPT_REVIEW", "/resource:receipts.json,receipts.json",
                 "/reference:System.Runtime.Serialization.dll", source.with_name("WallachiaReceipts.cs")]
    exe = "WallachiaReceipts.exe" if receipts else "WallachiaFields.exe" if fields else "WallachiaScan.exe"
    archive = "wallachia-receipts-windows.zip" if receipts else "wallachia-fields-windows.zip" if fields else "wallachia-windows.zip"
    if archives:
        original = subprocess.check_output(["git", "show", "17a03214abd2067d08f9d8f07b904039442714cb:docs/evidence/wallachia-folder-result.json"], cwd=evidence)
        assert hashlib.sha256(original).hexdigest() == "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f"
        names = json.loads(original)["archivesForReview"]
        paths = [name.removeprefix("dotaanalitic/") for name in names]
        assert len(set(paths)) == len(paths) == 153 and all(name == "dotaanalitic/" + p for name, p in zip(names, paths))
        assert all(not any(x in ("", ".", "..") or ":" in x or "\\" in x for x in p.split("/")) for p in paths)
    if archives or four:
        tables = set()
        for migration in (source.parents[2] / "packages/db/migrations").glob("*.sql"):
            tables.update(re.findall(r"(?i)\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)", migration.read_text(encoding="utf8")))
        (folder / "tables.json").write_text(json.dumps(sorted(tables)), encoding="utf8")
    if archives:
        (folder / "archives.json").write_text(json.dumps(paths), encoding="utf8")
        exe, archive = "WallachiaArchives.exe", "wallachia-archives-windows.zip"
        flags = ["/define:ARCHIVE_REVIEW", "/resource:archives.json,archives.json", "/resource:tables.json,tables.json",
                 source.with_name("WallachiaArchives.cs")]
    if four or four_fields or four_dumps:
        digest = hashlib.sha256(manifest).hexdigest()
        (folder / "Scope.cs").write_text(
            'using System.Text.RegularExpressions; internal static partial class WallachiaScan {\n'
            + 'private const string ManifestDigest = "' + digest + '";\n'
            + ('private const string FirstReportSha = "' + RETURN_DIGEST + '";\n' if four_fields else '')
            + 'private static readonly Regex Seasons = new Regex(@"(' + NAMES.pattern
            + ')", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);\n}', encoding="utf8")
        exe, archive = "FourEditionBO3.exe", "four-edition-bo3-windows.zip"
        flags = ["/define:FOUR_EDITIONS", "/resource:tables.json,tables.json", "Scope.cs", source.with_name("WallachiaArchives.cs")]
        if four_fields:
            exe, archive = "FourEditionFields.exe", "four-edition-fields-windows.zip"
            flags = ["/define:FOUR_FIELDS;FIELD_REVIEW","/resource:sources.json,sources.json","Scope.cs",
                     "/reference:System.Runtime.Serialization.dll",source.with_name("WallachiaFields.cs")]
        if four_dumps:
            from four_edition_return import COMMIT, RETURN_SHA
            from four_edition_fields_return import transferred
            first = transferred(COMMIT,"four-edition-bo3-result.json",RETURN_SHA)
            digests = {s for s,p in first["dumpProfiles"].items() if "994000/series_provision_batches/other" in p["matches"]}
            pins = {a["path"]:a["sha256"] for a in first["archiveInventory"] if a["sha256"] in digests}
            assert len(pins)==len(digests)==12
            assert all(p.startswith(".tools/") and p.endswith(".dump") and not any(
                k in ("",".","..") or ":" in k or "\\" in k for k in p.split("/")) for p in pins)
            for name,data in [("archives",sorted(pins)),("pins",pins),("tables",["series_provision_batches"])]:
                (folder/(name+".json")).write_text(json.dumps(data),encoding="utf8")
            exe, archive = "FourEditionDumpFields.exe", "four-edition-dump-fields-windows.zip"
            flags = ["/define:FOUR_DUMPS;ARCHIVE_REVIEW","Scope.cs",source.with_name("WallachiaArchives.cs"),
                     "/resource:archives.json,archives.json","/resource:pins.json,pins.json","/resource:tables.json,tables.json"]
    subprocess.run([compiler, "/nologo", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001",
                    "/out:" + exe, "/resource:targets.json,targets.json",
                    "/reference:System.Web.Extensions.dll", "/reference:System.Windows.Forms.dll", *flags, source],
                   cwd=folder, check=True)
    with ZipFile(evidence / archive, "x", compression=ZIP_DEFLATED) as bundle:
        bundle.write(folder / exe, exe)
