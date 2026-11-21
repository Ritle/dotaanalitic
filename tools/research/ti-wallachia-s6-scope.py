"""Check the two remaining main-event brackets against the frozen ID ledgers."""
import datetime as dt
import importlib.util
import json
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("scope", Path(__file__).with_name("essence-ii-scope.py"))
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)
OUTPUT = scope.ROOT / scope.EVIDENCE / "s3-09-ti-wallachia-s6-scope.json"
SOURCES = {"18324": ("ti-2025", "5d1266d6ca7c5bb098fa72aee9ce58653bb786c7d6d1f382bfad32e31f296d04"),
           "18920": ("wallachia-s6", "b0af9d399c21c745422081d5bd9b6a6b508df944feaf2b77aad5f309ebe8b77a")}


def normalized(name):
    token = scope.club(name)
    return {"teamvision": "parivision", "wildcardgaming": "wildcard", "roargaming": "roar"}.get(token, token)


def calculate():
    previous = scope.load(scope.EVIDENCE+"s3-09-essence-ii-scope.json", "6d01056e818b7e28cfaa2445702cb2264b44d40a015ff6ed8a955c82f9b2a1c2")
    window, = previous["possible"]
    summer = scope.load(scope.EVIDENCE+"s3-09-bo3-summer-screen.json","9f06e677ec444be4a2e36dae0694b108219abb9589e186a251c10b623e45c834")
    known_maps, known_keys = scope.exposure_keys(summer)
    clock = scope.load(scope.EVIDENCE+"s3-09-wallachia-s6-map-clocks.json","dab7196c3db6482570c871ebb87196aa15e264ba1a78ff6496645c85cc3d79c5")
    games = sorted(clock["games"],key=lambda g:g["position"])
    assert [g["position"] for g in games] == list(range(1,len(games)+1))
    clocks = {clock["id"]:[dt.datetime.fromisoformat(g["start"].replace("Z","+00:00")).timestamp() for g in games]}
    editions = {}
    for league,(slug,digest) in SOURCES.items():
        data = scope.load(scope.EVIDENCE+"s3-09-"+slug+"-membership.json.gz",digest)
        native_names = {"teamvision":"9572001","wildcard":"9651185","roar":"9885310"}
        for m in data["maps"]["data"]:
            for side in ("radiant","dire"):
                alias = scope.club(m[side])
                if alias in native_names:
                    assert m[side+"_team_id"] == native_names[alias]
        rows,orphans = scope.meetings(data, normalized, clocks if league=="18920" else None)
        for r in rows:
            del r["disclosedClub"]  # The placement fragment pertains solely to Essence II.
            keys = {json.dumps([p,i],separators=(",",":")) for p,i in [("opendota",r["series"]),("pandascore",r["panda"])]}
            r["excluded"] = bool(known_maps.intersection(r["maps"]) or known_keys.intersection(keys))
        remaining = [r for r in rows if not r["excluded"]]
        def ids(rows):
            return {i for r in rows for i in [*r["maps"],r["series"],r["panda"]]}
        hits = scope.archive_paths(ids(remaining))
        if hits:
            for r in remaining:
                r["textHits"] = scope.archive_paths(ids([r]))
                r["excluded"] = bool(r["textHits"])
        editions[league] = dict(sourceSha256=digest,edition=data["catalog"]["data"][0],observed=len(rows),
                                maps=sum(len(r["maps"]) for r in rows),unmatchedGroups=orphans,
                                upper=sum(not r["excluded"] for r in rows),remainingTextHits=hits,rows=rows)
    counts={r["league"]:r for r in summer["ceiling"]}
    counts.update(previous["editions"])
    counts.update(editions)
    total=sum(counts[i]["observed"] for i in window["leagues"])
    upper=sum(counts[i]["upper"] for i in window["leagues"])
    assert total==window["denominator"]
    return dict(format="ti-wallachia-s6-bracket-screen-v1",editions=editions,denominator=total,upper=upper,
                required=window["required"],gitBase=scope.GIT_BASE,globalExposureComplete=False,registered=False,targetSeriesScored=0)


if __name__ == "__main__":
    assert sys.argv[1:] in (["build"],["verify"])
    result=calculate()
    if sys.argv[1]=="build":
        with OUTPUT.open("x",encoding="utf-8",newline="\n") as stream:
            stream.write(json.dumps(result,indent=2)+"\n")
    else:
        assert json.loads(OUTPUT.read_bytes())==result
    print([(k,e["observed"],e["upper"],e["unmatchedGroups"]) for k,e in result["editions"].items()],result["upper"],result["denominator"])
