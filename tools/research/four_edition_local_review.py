"""Inspect local dump fields and compressed project JSON, emitting no result values."""
from collections import Counter
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

from four_edition_archive import E, MAX, NAMES, NUMBER, ROOT, targets
from review_four_edition_folder import validated

REPORT = ROOT / ".tools/four-edition-scanner/four-edition-bo3-result.json"
OUT = E / "s3-09-four-edition-local-archive-review.json"
COPY_ESC = {"n":"\n","r":"\r","t":"\t","b":"\b","f":"\f","v":"\v","\\":"\\"}


def contexts(value, path, pattern, counts):
    if isinstance(value, dict):
        for k,v in value.items():
            contexts(v,path+"."+(k if re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]{0,60}",k) else "*"),pattern,counts)
    elif isinstance(value, list):
        for v in value:
            contexts(v,path+"[]",pattern,counts)
    elif isinstance(value,str) and pattern.search(value):
        if value.lstrip().startswith(("{","[")):
            try:
                inner = json.loads(value)
            except ValueError:
                inner = None
            if inner is not None:
                contexts(inner,path+"(json)",pattern,counts)
                return
        if path.endswith(".fetchedAt") and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.994000Z",value):
            path += "/timestamp_fraction"
        counts[path] += 1
    elif isinstance(value,int) and pattern.fullmatch(str(value)):
        counts[path] += 1


def fields(path, table, pattern):
    counter = Counter()
    cols = []
    proc = subprocess.Popen([ROOT/".tools/pgsql/bin/pg_restore.exe","--data-only","-t",table,"-f","-",path],stdout=subprocess.PIPE)
    for raw in proc.stdout:
        line = raw.decode().rstrip("\r\n")
        if line.startswith("COPY public."):
            cols = line.split(" (")[1].split(")")[0].split(", ")
        elif line == r"\.":
            cols = []
        elif cols:
            values = line.split("\t")
            assert len(values)==len(cols)
            for column,value in zip(cols,values):
                if pattern.search(value):
                    decoded = re.sub(r"\\([\\nrtbfv])",lambda m:COPY_ESC[m[1]],value)
                    contexts(decoded,column,pattern,counter)
    assert proc.wait()==0 and not cols
    return dict(counter)


def review():
    ids = targets()
    all_ids = set().union(*ids.values())
    sha,data = validated(REPORT,ids)
    db = {}
    compressed = []
    for a in data["archiveInventory"]:
        name = a["path"]
        if not name.endswith((".json.gz",".dump")):
            continue
        p = ROOT/name
        assert hashlib.sha256(p.read_bytes()).hexdigest()==a["sha256"]
        if name.endswith(".json.gz"):
            with gzip.open(p) as f:
                raw = f.read(MAX+1)
            assert len(raw)<=MAX
            content = raw.decode("utf-8")
            matches = sorted(all_ids.intersection(NUMBER.findall(content)))
            if matches or NAMES.search(content):
                compressed.append({"path":name,"sha256":a["sha256"],"ids":matches,"editionName":bool(NAMES.search(content))})
            continue
        profile = data["dumpProfiles"][a["sha256"]]
        numeric = {k:v for k,v in profile["matches"].items() if k.split("/")[0].isdigit()}
        reviewed = {}
        if numeric:
            assert {k.split("/",1)[0] for k in numeric}=={"994000","994742"}
            reviewed["series_provision_batches"] = fields(p,"series_provision_batches",re.compile(r"(?<!\d)994000(?!\d)"))
            assert sum(reviewed["series_provision_batches"].values())==numeric["994000/series_provision_batches/other"]
        for table in ("roster_catalogue_cache","v1_retest_model_artifacts","leagues","provider_reference_snapshots"):
            if any(k.endswith("/"+table+"/name") for k in profile["matches"]):
                reviewed[table] = fields(p,table,NAMES)
        db[a["sha256"]] = {"rows":profile["screenedRows"],"matches":profile["matches"],"fieldContexts":reviewed}
    return {"format":"four-edition-local-archive-review-v1","scannerReturnSha256":sha,
            "textFiles":data["counts"]["textFiles"],"textHits":data["hits"],"unreadAtScan":data["unread"],
            "archiveFiles":len(data["archiveInventory"]),"jsonGzipChecked":sum(a["path"].endswith(".json.gz") for a in data["archiveInventory"]),
            "jsonGzipHits":compressed,"dumpProfiles":db,"oldPcChecked":False,"registered":False,"targetSeriesScored":0}


if __name__=="__main__":
    assert sys.argv[1:] in (["build"],["verify"])
    result = review()
    if sys.argv[1]=="build":
        with OUT.open("x",encoding="utf8",newline="\n") as f:
            json.dump(result,f,indent=2)
            f.write("\n")
    else:
        assert result==json.loads(OUT.read_bytes())
    print("dump profiles",len(result["dumpProfiles"]),"matched compressed JSON",len(result["jsonGzipHits"]))
