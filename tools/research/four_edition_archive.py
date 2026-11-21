"""Compare the frozen BO3 roster with historical Git objects without exporting source lines."""
from collections import Counter
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
from zipfile import ZipFile, is_zipfile

ROOT = Path(__file__).resolve().parents[2]
E = ROOT / "docs/evidence"
PREFIX = "s3-09-"
HEADS = ["afc88fbc612d2782f2bdbc40c28a998eda4cb6bd", "32b0b55c5da988dc06a5fa5593688d0542e4cc88"]
NAMES = re.compile(r"\b(?:the[ _-]+international[ _-]+2025|ti[ _-]?(?:2025|14)|pgl[ _-]+wallachia[ _:#-]+(?:season[ _-]*|s)?6|(?:esports[ _-]+world[ _-]+cup|ewc)[ _-]+2025|blast[ _-]+slam[ _:#-]+(?:iv|4))\b", re.I)
NUMBER = re.compile(r"(?<![0-9])[1-9][0-9]{5,10}(?![0-9])")
MAX = 48 * 1024 * 1024


def targets():
    scope = runpy.run_path(str(Path(__file__).with_name("essence-ii-scope.py")))
    def load(name, digest):
        return scope["load"]("docs/evidence/" + PREFIX + name, digest)
    previous = load("four-edition-extended-history.json","7278db0420f8db140f4f1508772ed7ad101a083918c585bbac0b60ad76080570")
    groups = load("ti-wallachia-s6-scope.json",previous["inputs"]["docs/evidence/"+PREFIX+"ti-wallachia-s6-scope.json"])["editions"]
    groups.update({"17419":load("essence-ii-scope.json",previous["inputs"]["docs/evidence/"+PREFIX+"essence-ii-scope.json"])["editions"]["17419"]})
    summer = load("bo3-summer-screen.json",previous["inputs"]["docs/evidence/"+PREFIX+"bo3-summer-screen.json"])
    ewc = load("ewc-2025-membership.json.gz","e690abfb643aeb3c0e355a48736599db5ad6378c0d9fafc46ca53e0583b41982")
    ewc["valve"]["data"]["nodes"] = [n for n in ewc["valve"]["data"]["nodes"] if n["maps"]]
    def club(name):
        token = scope["club"](name)
        return {"bbteam":"betboomteam","talonesports":"talon"}.get(token, token)
    rows, orphans = scope["meetings"](ewc, club)
    assert not orphans and len(rows) == 17
    groups["18375"] = {"rows":rows}
    known_maps, known_keys = scope["exposure_keys"](summer)
    sets = {"maps":set(), "openDotaSeries":set(), "pandaScoreMeetings":set()}
    ready = {(r["edition"],r["series"]):r for r in previous["isolated"]["rows"] if r["ready"]}
    for league, group in groups.items():
        for r in group["rows"]:
            if (league,r["series"]) not in ready:
                continue
            assert ready[league,r["series"]]["first"] in r["maps"]
            assert known_maps.isdisjoint(r["maps"])
            for provider, key in [("opendota","series"),("pandascore","panda")]:
                assert json.dumps([provider,r[key]],separators=(",",":")) not in known_keys
            for group_key, ids in [("maps",r["maps"]),("openDotaSeries",[r["series"]]),("pandaScoreMeetings",[r["panda"]])]:
                assert sets[group_key].isdisjoint(ids) and all(NUMBER.fullmatch(i) for i in ids)
                sets[group_key].update(ids)
    assert len(ready) == len(sets["openDotaSeries"]) == len(sets["pandaScoreMeetings"]) == 104
    return {k:sorted(v) for k,v in sets.items()}


def scan_git(ids):
    numbers = set().union(*ids.values())
    hits, unread, counts = [], [], Counter()
    def inspect(raw, path, oid, depth=0):
        if depth > 3 or len(raw) > MAX:
            unread.append([path,oid,"size_or_depth"])
            return
        if raw.startswith(b"\x1f\x8b"):
            with gzip.open(io.BytesIO(raw)) as stream:
                inspect(stream.read(MAX+1), path+"!gzip", oid, depth+1)
            return
        if is_zipfile(io.BytesIO(raw)):
            with ZipFile(io.BytesIO(raw)) as z:
                for item in z.infolist():
                    if item.is_dir():
                        continue
                    if item.file_size > MAX:
                        unread.append([path+"!"+item.filename,oid,"size"])
                        continue
                    inspect(z.read(item), path+"!"+item.filename, oid, depth+1)
            return
        try:
            decoded = raw.decode("utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
            if "\0" in decoded:
                raise ValueError()
        except ValueError:
            unread.append([path,oid,"binary_or_encoding"])
            return
        counts["text"] += 1
        found = sorted(numbers.intersection(NUMBER.findall(decoded)))
        edition = sorted(set(m.group().lower() for m in NAMES.finditer(decoded)))
        if found or edition:
            hits.append({"path":path,"object":oid,"ids":found,"editionNames":edition})

    def git(*args,input=None):
        return subprocess.check_output(["git",*args],cwd=ROOT,input=input)
    objects = dict(row.partition(b" ")[::2] for row in git("rev-list","--objects",*HEADS).splitlines())
    info = git("cat-file","--batch-check",input=b"\n".join(objects)+b"\n")
    with subprocess.Popen(["git","cat-file","--batch"],cwd=ROOT,stdin=subprocess.PIPE,stdout=subprocess.PIPE) as child:
        for header in info.splitlines():
            oid,kind,size = header.split()
            if kind != b"blob":
                continue
            counts["blobs"] += 1
            path = objects[oid].decode("utf8")
            if int(size)>MAX:
                unread.append([path,oid.decode(),"size"])
                continue
            child.stdin.write(oid+b"\n")
            child.stdin.flush()
            assert child.stdout.readline().rstrip() == header
            data = child.stdout.read(int(size))
            assert len(data)==int(size) and child.stdout.read(1)==b"\n"
            inspect(data,path,oid.decode())
        child.stdin.close()
        assert child.wait()==0
    transfer = ROOT / "DraftLab-H2-transfer.zip"
    data = transfer.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    inspect(data,transfer.name,digest)
    return {"format":"four-edition-git-archive-screen-v1","heads":HEADS,
            "commits":int(git("rev-list","--count",*HEADS)), "counts":dict(counts),
            "targets":ids,"transferSha256":digest,"hits":hits,"unread":unread,"registered":False,"targetSeriesScored":0}


if __name__ == "__main__":
    assert sys.argv[1:] in (["build"],["verify"])
    report = scan_git(targets())
    file = E / (PREFIX+"four-edition-git-archive.json")
    if sys.argv[1]=="build":
        with file.open("x",encoding="utf8",newline="\n") as out:
            json.dump(report,out,indent=2)
            out.write("\n")
    else:
        assert json.loads(file.read_bytes()) == report
    print(report["counts"],"matching documents",len(report["hits"]),"unread",len(report["unread"]))
