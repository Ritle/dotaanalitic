"""Review the old-PC return without emitting any match results."""
from collections import Counter
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

from four_edition_archive import E, ROOT, targets
from review_four_edition_folder import ID_FIELDS, validated

COMMIT = "99e0bc27bba09ddb775568d337e9ff459d698788"
RETURN_SHA = "a3cbb141528bd423511ca85dbcd4f214d924547c103e406648203e619ac8a16f"
SCANS = ROOT / ".tools/four-edition-scanner"
OUT = E / "s3-09-four-edition-return-review.json"


def ordered(obj, keys):
    assert set(obj) == set(keys.split())
    return {k:obj[k] for k in keys.split()}


def reproduce_plans(expected):
    # PostgreSQL jsonb changes key order. Restore the original preview writer's
    # order; accept each document only on a full byte-for-byte SHA-256 match.
    dump, = (ROOT / ".tools/restore-current-20261118T233000Z").rglob("*.dump")
    assert hashlib.sha256(dump.read_bytes()).hexdigest()=="6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668"
    raw = subprocess.check_output([ROOT/".tools/pgsql/bin/pg_restore.exe","--data-only","-t","series_provision_batches","-f","-",dump])
    columns = []
    result = {}
    for line in raw.decode().splitlines():
        if line.startswith("COPY public.series_provision_batches ("):
            columns = line.split(" (")[1].split(")")[0].split(", ")
        elif line == r"\.":
            columns = []
        elif columns and "994000" in line:
            value = json.loads(line.split("\t")[columns.index("plan")])
            sid, = value["request"]["providerSeriesIds"]
            if sid not in expected:
                continue
            plan = ordered(value,"policyVersion request status groups remoteMembershipCompleteness historicalAvailability trainingReady deployable fingerprint")
            plan["request"] = ordered(plan["request"],"providerSeriesIds snapshotAt")
            groups = []
            for group in plan["groups"]:
                g = ordered(group,"providerSeriesId teamAId teamBId leagueId bestOf mapIds existingSeriesId reasons maps receipts")
                g["maps"] = [ordered(m,"id isPro ingestState dataRevision startedAt seriesId linkedProvider linkedProviderSeriesId radiant dire league externalRadiant externalDire externalLeague outcome") for m in g["maps"]]
                g["receipts"] = [ordered(r,"id mapId canonicalMapId status fetchedAt sha256 seriesId seriesType payloadMapId radiant dire league") for r in g["receipts"]]
                groups.append(g)
            plan["groups"] = groups
            body = json.dumps(plan,ensure_ascii=False,indent=2)+"\n"
            digest = hashlib.sha256(body.encode()).hexdigest()
            if digest == expected[sid]:
                times = [r["fetchedAt"] for g in groups for r in g["receipts"] if r["fetchedAt"].endswith(".994000Z")]
                assert len(re.findall(r"(?<!\d)994000(?!\d)",body)) == len(times) > 0
                result[sid] = {"sha256":digest,"receiptTimestampMatches":len(times)}
    return result


def review():
    ids = targets()
    spec = COMMIT+":docs/evidence/four-edition-bo3-result.json"
    incoming = subprocess.check_output(["git","-C",ROOT/".tools/four-edition-transfer","show",spec])
    assert hashlib.sha256(incoming).hexdigest()==RETURN_SHA
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        p=Path(tmp)/"report.json"
        p.write_bytes(incoming)
        _,r=validated(p,ids)
    local_sha,l=validated(SCANS/"four-edition-bo3-result.json",ids)
    assert local_sha=="47099c1d9eda3ab33e4c1410eb5ee30dbb53e656500bd137c7b88316b5c3d1a9"
    a=subprocess.check_output(["git","show","32b0b55c5da988dc06a5fa5593688d0542e4cc88:docs/evidence/wallachia-archives-result.json"],cwd=ROOT)
    assert hashlib.sha256(a).hexdigest()=="864f810c9cf12873a75a282244ffc74152cf22f2d303f5f4851462eaa813bfff"
    archive_bytes={(h["sha256"],h["bytes"]) for h in json.loads(a)["hits"]+l["archiveInventory"]}
    assert all((h["sha256"],h["bytes"]) in archive_bytes for h in r["archiveInventory"])
    empty=hashlib.sha256(b"").hexdigest()
    dumps={h["sha256"] for h in r["archiveInventory"] if h["path"].endswith(".dump")}
    assert dumps-{empty}==set(r["dumpProfiles"])
    known={k for p in l["dumpProfiles"].values() for k in p["matches"]}
    for sha,profile in r["dumpProfiles"].items():
        assert profile["copyTables"]>0 and profile["screenedRows"]>=0 and set(profile["matches"])<=known
        if sha in l["dumpProfiles"]:
            assert profile==l["dumpProfiles"][sha]
    candidate_maps=set(ids["maps"])
    keys={(provider,i) for provider,k in [("opendota","openDotaSeries"),("pandascore","pandaScoreMeetings")] for i in ids[k]}
    ledger=(ROOT/".tools/s304-series-reconciliation-r1.json").read_bytes()
    assert hashlib.sha256(ledger).hexdigest()=="ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3"
    sources=json.loads(ledger)["result"]["input"]["sources"]
    bound=[]
    for h in r["hits"]:
        projections=[s for s in sources if s["sha256"]==h["sha256"]]
        if not projections:
            continue
        rows=[row for s in projections for row in s["rows"]]
        native={tuple(json.loads(k)) for s in projections for k in s["standaloneSeriesKeys"]}
        native.update(tuple(json.loads(row["seriesKey"])) for row in rows if row["seriesKey"])
        assert not (keys & native or candidate_maps & {row["matchId"] for row in rows})
        bound.append(h["path"])
    sci,=[h for h in r["hits"] if h["pandaScoreMeetings"]]
    assert any(h["sha256"]==sci["sha256"] and h["pandaScoreMeetings"]==sci["pandaScoreMeetings"] for h in l["hits"])
    numeric=[h for h in r["hits"] if any(h[k] for k in ID_FIELDS) and h!=sci]
    assert all(h["openDotaSeries"]==["994000"] and not h["maps"] for h in numeric)
    plan_hashes={Path(h["path"]).stem.removeprefix("series-plan-"):h["sha256"] for h in numeric if "/series-plan-" in h["path"]}
    reproduced=reproduce_plans(plan_hashes)
    pending=[h["path"] for h in numeric if h["sha256"] not in {v["sha256"] for v in reproduced.values()}]
    ti=json.loads(gzip.decompress((E/"s3-09-ti-2025-membership.json.gz").read_bytes()))["maps"]["data"]
    ti_types={m["match_id"]:m["series_type"] for m in ti}
    outcome_types=Counter()
    for h in r["hits"]:
        if "/outcomes/map-" in h["path"]:
            m=h["path"].split("map-")[-1].split(".")[0]
            assert m not in candidate_maps and h["path"] in bound
            outcome_types[{1:"excludedTiBo3",2:"tiBo5",None:"outsideTi"}.get(ti_types.get(m),"other")]+=1
    return {"format":"four-edition-old-pc-review-v1","commit":COMMIT,"sha256":RETURN_SHA,"localReportSha256":local_sha,
            "textFiles":r["counts"]["textFiles"],"matchingFiles":len(r["hits"]),"matchingNativeProjections":bound,
            "outcomeFilesByScope":dict(outcome_types),"archivesWithKnownBytes":len(r["archiveInventory"]),
            "nonemptyDumpProfiles":len(dumps-{empty}),"emptyDumpFiles":sum(h["sha256"]==empty for h in r["archiveInventory"]),
            "dumpProfilesIdenticalToLocal":len(dumps & set(l["dumpProfiles"])),
            "dumpProfilesWithOtherNumber":sum("994000/series_provision_batches/other" in p["matches"] for p in r["dumpProfiles"].values()),
            "fileReadIssues":r["unread"],"numericTargetFiles":len(numeric),"reproducedPlans":reproduced,
            "unresolvedNumberFiles":pending,"heldSeries":["994000"] if pending else [],"registrationAllowed":False,"targetSeriesScored":0}


if __name__=="__main__":
    assert sys.argv[1:] in (["build"],["verify"])
    result=review()
    if sys.argv[1]=="build":
        with OUT.open("x",encoding="utf8",newline="\n") as f:
            json.dump(result,f,indent=2)
            f.write("\n")
    else:
        assert result==json.loads(OUT.read_bytes())
    print("reproduced plans",len(result["reproducedPlans"]),"unresolved numeric files",len(result["unresolvedNumberFiles"]))
