"""Replay the old-PC proof and project only membership and team identifiers for registration."""
import gzip
import hashlib
import json
import re
import runpy
import subprocess
from pathlib import Path

from four_edition_fields_return import calculate, transferred
from four_edition_return import COMMIT as FIRST, RETURN_SHA, E, ROOT


def sealed(path, digest):
    raw = path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == digest, path
    return json.loads(gzip.decompress(raw) if path.suffix == ".gz" else raw)


def archive_proof():
    reference = calculate()
    assert reference == sealed(E/"s3-09-four-edition-fields-return-review.json",
                               "4dd7702f1478fecdb9b1ed5aa52d8f2ea81f13920a88c9c61ea73f8ad447f260")
    first = transferred(FIRST, "four-edition-bo3-result.json", RETURN_SHA)
    control = sealed(E/"s3-09-four-edition-dump-field-control.json","542611d6601d325272b05aa04f0e95ce8bb416ba5545c04229d5cd7af2f6b3f3")
    commit = "8bd1ad80ed3cf56352825d624925de0cff18f6c9"
    digest = "5a3f8eca93d1599a49e3ce64f553271916436c52267b15fe5ee027a3f5edaef9"
    report = transferred(commit,"four-edition-dump-fields-result.json",digest)
    assert report["format"] == control["format"] and not report["unread"] and not report["archivesForReview"]
    assert report["manifestSha256"] == first["manifestSha256"] == control["manifestSha256"]
    hashes = set(reference["dumpProfilesAwaitingFieldProof"]) | {control["controlDumpSha256"]}
    paths = [r for r in first["archiveInventory"] if r["sha256"] in hashes]
    assert len(paths) == len(hashes) == 12 and set(report["dumpProfiles"]) == hashes
    assert sorted(report["hits"],key=lambda r:r["path"]) == sorted(paths,key=lambda r:r["path"])
    for sha,p in report["dumpProfiles"].items():
        assert p["copyTables"] == 1 and p["screenedRows"] > 0 and p["skippedPrivateTables"] == 0
        assert p["matches"] == control["matches"]
        assert sum(p["matches"].values()) == first["dumpProfiles"][sha]["matches"]["994000/series_provision_batches/other"]
    return {"commit":commit,"reportSha256":digest,"manifestSha256":report["manifestSha256"],"dumpCount":len(paths)}


def canonical_registry(inventory, provider_ids):
    # Read only the organization directory and its sequence from the pinned backup.
    dump, = (ROOT/".tools/restore-current-20261118T233000Z").rglob("*.dump")
    assert hashlib.sha256(dump.read_bytes()).hexdigest() == "6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668"
    sql = subprocess.check_output([ROOT/".tools/pgsql/bin/pg_restore.exe","--data-only","--table=teams",
                                   "--table=teams_id_seq","--file=-",dump]).decode("utf8").replace("\r\n","\n")
    seq, = re.findall(r"setval\('public\.teams_id_seq', ([0-9]+), true\)",sql)
    header, = re.findall(r"^COPY public\.teams \(([^)]+)\) FROM stdin;$",sql,re.M)
    columns = header.split(", ")
    block = sql.split(" FROM stdin;\n",1)[1].split("\n\\.\n",1)[0]
    by_id, by_provider = {}, {}
    def bind(provider, local):
        assert str(int(local)) == local
        if provider is not None:
            assert str(int(provider)) == provider
            assert by_provider.setdefault(provider,local) == local
            assert by_id.get(local) in (None,provider)
            by_id[local] = provider
        else:
            by_id.setdefault(local,None)
    for line in block.splitlines():
        values = dict(zip(columns,line.split("\t"),strict=True))
        provider = values["opendota_team_id"]
        bind(None if provider == r"\N" else provider,values["id"])
    metadata = {m["matchId"]:m for m in inventory["metadata"]}
    for m in inventory["source"]["candidates"]:
        for side in ("radiant","dire"):
            local = m[side+"TeamId"]
            if local is not None:
                bind(metadata[m["matchId"]][side+"ProviderTeamId"],local)
    return {"sourceDumpSha256":"6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668",
            "firstTemporaryId":str(1+max(int(seq),max(map(int,by_id)))),
            "rows":[{"providerId":p,"existingId":by_provider.get(p)} for p in sorted(provider_ids,key=int)]}


def project():
    history = sealed(E/"s3-09-four-edition-extended-history.json","7278db0420f8db140f4f1508772ed7ad101a083918c585bbac0b60ad76080570")
    def source(file):
        return sealed(ROOT/file,history["inputs"][file])
    prefix = "docs/evidence/s3-09-"
    groups = source(prefix+"ti-wallachia-s6-scope.json")["editions"]
    groups["17419"] = source(prefix+"essence-ii-scope.json")["editions"]["17419"]
    ewc = sealed(E/"s3-09-ewc-2025-membership.json.gz","e690abfb643aeb3c0e355a48736599db5ad6378c0d9fafc46ca53e0583b41982")
    ewc["valve"]["data"]["nodes"] = [n for n in ewc["valve"]["data"]["nodes"] if n["maps"]]
    scope = runpy.run_path(str(Path(__file__).with_name("essence-ii-scope.py")))
    def club(name):
        key = scope["club"](name)
        return {"bbteam":"betboomteam","talonesports":"talon"}.get(key,key)
    ewc_rows, orphans = scope["meetings"](ewc,club)
    assert not orphans and len(ewc_rows)==17
    summer = source(prefix+"bo3-summer-screen.json")
    known_maps,known_keys = scope["exposure_keys"](summer)
    groups["18375"] = {"rows":ewc_rows}
    providers, meetings = set(), []
    for edition,group in groups.items():
        for r in group["rows"]:
            keys = {json.dumps([provider,r[k]],separators=(",",":")) for provider,k in [("opendota","series"),("pandascore","panda")]}
            archived = bool(known_keys.intersection(keys) or known_maps.intersection(r["maps"]))
            selected = next((v for v in history["isolated"]["rows"] if v["edition"]==edition and v["series"]==r["series"]),None)
            assert bool(selected) == (not archived)
            meetings.append({"edition":edition,"seriesId":r["series"],"mapIds":r["maps"],"pandaScoreMeetingId":r["panda"],
                             "nodeId":r["node"],"included":bool(selected)})
    for edition,slug in [("18324","ti-2025"),("18920","wallachia-s6"),("17419","slam-iv"),("18375","ewc-2025")]:
        membership = ewc if edition=="18375" else source(prefix+slug+"-membership.json.gz")
        firsts = {v["first"] for v in history["isolated"]["rows"] if v["edition"]==edition}
        providers.update(m[k] for m in membership["maps"]["data"] if m["match_id"] in firsts for k in ("radiant_team_id","dire_team_id"))
    inventory = source(".tools/s309-wallachia-replayed-inventory-profiles-four-edition.json")
    return {"meetings":meetings,"registry":canonical_registry(inventory,providers),"archive":archive_proof()}


if __name__=="__main__":
    print(json.dumps(project()))
