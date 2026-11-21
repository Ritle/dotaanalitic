"""Reconcile the field scanner's frozen inputs, without loading target map results."""
from collections import Counter
import hashlib
import json
import re
import subprocess
import sys

from four_edition_return import COMMIT as FIRST, RETURN_SHA, E, ROOT, review

COMMIT = "039a39eb8c2558aaa7ae2c60cb95a4929acba3ac"
SHA = "334e794089820fa3379568f66d94146c21719a697370e36073cf8e92afaf1c5c"
OUT = E / "s3-09-four-edition-fields-return-review.json"


def transferred(commit, name, digest):
    raw = subprocess.check_output(["git", "-C", ROOT/".tools/four-edition-transfer",
                                   "show", commit+":docs/evidence/"+name])
    assert hashlib.sha256(raw).hexdigest() == digest
    return json.loads(raw)


def calculate():
    first = transferred(FIRST, "four-edition-bo3-result.json", RETURN_SHA)
    second = transferred(COMMIT, "four-edition-bo3-fields-result.json", SHA)
    prior = review()
    assert second["format"] == "four-edition-bo3-fields-v1"
    assert second["manifestSha256"] == first["manifestSha256"] and second["firstReportSha256"] == RETURN_SHA
    assert not second["unread"] and not second["archivesForReview"]
    proven = {v["sha256"] for v in prior["reproducedPlans"].values()}
    expected = {s["path"]:s for s in first["hits"]+first["unread"]
                if s.get("sha256") not in proven and not s["path"].endswith((".dump","/pdist-seuclidean-ml-iris.txt"))
                and "/outcomes/map-" not in s["path"]}
    rows = {s["path"]:s for s in second["hits"]}
    assert set(rows) == set(expected) and len(rows) == len(second["hits"]) == second["counts"]["textFiles"] == 42
    numbers, categories = {}, Counter()
    for path,s in rows.items():
        src = expected[path]
        assert re.fullmatch("[0-9a-f]{64}",s["sha256"]) and not s["missingExpected"]
        assert s["hashPinned"] is ("sha256" in src)
        assert not s["hashPinned"] or src["sha256"] == s["sha256"]
        found = set()
        for key,count in s["contexts"].items():
            token,field,kind = key.split("/")
            assert type(count) is int and count > 0
            found.add(token)
            if token == "994000":
                assert path in prior["unresolvedNumberFiles"] and kind == "timestamp_fraction"
                numbers[path] = numbers.get(path,0)+count
            else:
                assert token.startswith("season-") and kind == "edition_name"
                assert field in {"team_name","name"} or (field=="other" and path==".tools/s1-08-patch60-valve-details.json")
            categories[kind] += count
        if s["hashPinned"]:
            tokens = {n for k in ["maps","openDotaSeries","pandaScoreMeetings"] for n in src[k]}
            assert found == tokens | {"season-"+n for n in src["editionNames"]}
    assert set(numbers) == set(prior["unresolvedNumberFiles"]) and sum(numbers.values()) == 24

    patch = json.loads((E/"s1-08-patch60-source-audit.json").read_bytes())
    path = ".tools/s1-08-patch60-valve-details.json"
    assert any(a["file"]==path and a["sha256"]==rows[path]["sha256"] for a in patch["artifacts"])
    news = []
    for src in patch["valveSources"]:
        if "/ISteamNews/" not in src["url"]:
            continue
        digest = src["payloadSha256"]
        raw = (ROOT/".tools"/("four-edition-steam-news-"+digest+".json")).read_bytes()
        assert hashlib.sha256(raw).hexdigest()==digest
        titles = [n["title"] for n in json.loads(raw)["appnews"]["newsitems"] if "the international 2025" in n["title"].lower()]
        outcome_words = [t for t in titles if re.search(r"win(?:ner)?|champion|finalist|defeat|victor|runner.up|eliminat",t,re.I)]
        assert [t.lower() for t in outcome_words]==["the international 2025 grand champions"]
        news.append({"sha256":digest,"matchingTitles":len(titles)})
    assert len(news)==3 and sum(n["matchingTitles"] for n in news)==rows[path]["contexts"]["season-The International 2025/other/edition_name"]

    local = json.loads((E/"s3-09-four-edition-local-archive-review.json").read_bytes())
    other = "994000/series_provision_batches/other"
    pending = []
    for digest,profile in first["dumpProfiles"].items():
        if other not in profile["matches"]:
            continue
        reference = local["dumpProfiles"].get(digest)
        if reference is None:
            pending.append(digest)
        else:
            assert reference["matches"]==profile["matches"]
            contexts = reference["fieldContexts"]["series_provision_batches"]
            assert all(k.endswith("fetchedAt/timestamp_fraction") for k in contexts)
            assert sum(contexts.values()) == profile["matches"][other]
    history = json.loads((E/"s3-09-four-edition-extended-history.json").read_bytes())
    assert history["isolated"]["eligible"] == history["required"] == history["potential"] == 104
    assert any(r["ready"] and r["series"]=="994000" for r in history["isolated"]["rows"])
    return {"commit":COMMIT,"sha256":SHA,"firstReportSha256":RETURN_SHA,"filesMatchedToPlan":len(rows),
            "previouslyUnreadFilesRead":sum(not s["hashPinned"] for s in rows.values()),
            "timestampOccurrences":numbers,"priorPlanTimestampOccurrences":sum(v["receiptTimestampMatches"] for v in prior["reproducedPlans"].values()),
            "patchNewsTitleChecks":news,"resolvedTextHold":"994000","inputReady":history["isolated"]["eligible"],
            "denominator":history["denominator"],"dumpProfilesAwaitingFieldProof":sorted(pending),
            "registered":False,"targetSeriesScored":0}


if __name__=="__main__":
    assert sys.argv[1:] in (["build"],["verify"])
    result = calculate()
    if sys.argv[1]=="build":
        with OUT.open("x",encoding="utf8",newline="\n") as f:
            json.dump(result,f,indent=2)
            f.write("\n")
    else:
        assert result == json.loads(OUT.read_bytes())
    print("Checked",result["filesMatchedToPlan"],"files;",len(result["dumpProfilesAwaitingFieldProof"]),"dump profiles await field proof")
