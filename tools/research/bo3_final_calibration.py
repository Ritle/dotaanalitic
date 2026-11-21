"""Replay the existing chronological BO3 slope policy on the final Elo snapshot."""
import argparse
import hashlib
import json
import math
from pathlib import Path

from bo3_elo_shrinkage import EVIDENCE, load, metrics, probability, walk

DIRECT = "335bbb5611a3a86d070ef9aca614636e17dd4e79948e30b282ac0f95c492b306"
REFERENCE = "3bb94da909cbf2047af2708062aab45e55fa94af0194089805f13eaac6236fb4"
OUTPUT = EVIDENCE / "s3-09-bo3-final-calibration.json"


def editions_for_walk(direct, reference):
    # Reuse the original warmup and calendar. Only target-edition Elo inputs change.
    dev_key = "s3-09-bo3-midpoint-development"
    dev = load(dev_key, reference["sources"][dev_key])
    by_id = {r["seriesId"]: r for r in direct["rows"]}
    assert len(by_id) == len(direct["rows"])
    labels = {}
    for scope, digest in direct["terminalHashes"].items():
        terminal = load("s3-09-" + scope + "-bo3-terminal-assessment", digest)
        for label in terminal["labels"]:
            assert label["status"] == "verified" and label["seriesId"] not in labels
            labels[label["seriesId"]] = label
    assert labels.keys() == by_id.keys()
    warmup = []
    used_maps = set()
    for r in dev["rows"]:
        assert r["seriesKey"].removeprefix("opendota:") not in by_id
        assert used_maps.isdisjoint(r["mapIds"])
        used_maps.update(r["mapIds"])
        if r["eloDifference"] is not None:
            warmup.append({"seriesId": r["seriesKey"].removeprefix("opendota:"),
                           "eloDifference": r["eloDifference"], "teamAWon": r["teamAWon"]})
    editions = []
    for previous in reference["folds"]:
        edition = {k: previous[k] for k in ("id", "startDay", "endExclusive", "denominator")}
        if edition["id"] == dev["leagueId"]:
            assert previous["eligible"] == len(warmup) and not previous["trainingEditions"]
            edition["rows"] = warmup
        else:
            edition["rows"] = []
            for r in direct["rows"]:
                if r["edition"] != edition["id"]:
                    continue
                games = labels[r["seriesId"]]["maps"]
                assert all(edition["startDay"] <= m["startedAt"][:10] <= m["completedAt"][:10] < edition["endExclusive"]
                           for m in games)
                game_ids = {m["mapId"] for m in games}
                assert len(game_ids) == len(games) and used_maps.isdisjoint(game_ids)
                used_maps.update(game_ids)
                assert math.isclose(probability(r["eloDifference"], 1), r["probability"], abs_tol=1e-14, rel_tol=0)
                assert r["teamAWon"] == (sum(m["winner"] == r["teamAId"] for m in games) == 2)
                edition["rows"].append({k: r[k] for k in ("seriesId", "cutoffAtUs", "featureSha256", "eloDifference", "teamAWon")})
        editions.append(edition)
    assert sum(len(e["rows"]) for e in editions) == len(warmup) + len(by_id)
    return editions


def paired_bounds(rows, rules):
    # One common draw per series for the three forecasts; compare their fixed out-of-fold predictions.
    config = rules["bootstrap"]
    assert config["unit"] == "series" and config["rng"] == "Mulberry32"
    assert config["quantileInterpolation"] == "linear_index_n_minus_one_times_q"
    state = config["seed"]
    mask = 2**32 - 1
    n = len(rows)

    def index():
        nonlocal state
        state = (state + 0x6D2B79F5) & mask
        t = ((state ^ (state >> 15)) * (state | 1)) & mask
        t = (t ^ (t + ((t ^ (t >> 7)) * (t | 61)))) & mask
        return ((t ^ (t >> 14)) * n) // 2**32

    def losses(p, y):
        clipped = min(1 - rules["probabilityClip"], max(rules["probabilityClip"], p))
        return (p - y)**2, -math.log(clipped) if y else -math.log1p(-clipped)

    values = []
    for r in sorted(rows, key=lambda r: (int(r["cutoffAtUs"]), int(r["seriesId"]))):
        b, l = losses(r["calibrated"], r["teamAWon"])
        b0, l0 = losses(r["map"], r["teamAWon"])
        values.append((b - b0, l - l0, b - .25, l - math.log(2)))
    draws = [[], [], [], []]
    for _ in range(config["pairedDraws"]):
        sample = [values[index()] for _ in range(n)]
        for dest, column in zip(draws, zip(*sample)):
            dest.append(math.fsum(column) / n)
    rank = (config["pairedDraws"] - 1) * config["upperQuantile"]
    bounds = {}
    for key, column in zip(("brierVsDirect", "logLossVsDirect", "brierVsConstant", "logLossVsConstant"), draws):
        column.sort()
        lower = math.floor(rank)
        bounds[key] = column[lower] + (rank - lower) * (column[math.ceil(rank)] - column[lower])
    return bounds


def build():
    direct = load("s3-09-bo3-final-direct-quality", DIRECT)
    reference = load("s3-09-bo3-elo-shrinkage", REFERENCE)
    assert direct["developmentOnly"] and not direct["independent"] and not direct["activated"]
    policy_file = Path(__file__).with_name("series-validation-policy.json").read_bytes()
    assert hashlib.sha256(policy_file).hexdigest() == direct["policyHash"]
    rules = json.loads(policy_file)["evaluation"]
    folds, pooled = walk(editions_for_walk(direct, reference))
    rows = [r for f in folds for r in f["predictions"]]
    assert len(rows) == direct["evaluated"] == len({r["seriesId"] for r in rows})
    assert len({f["id"] for f in folds if f["predictions"]}) == len(direct["editions"])
    for key in ("correct", "brier", "logLoss", "ece"):
        assert math.isclose(pooled["map"][key], direct["all"]["direct"][key], abs_tol=1e-12, rel_tol=0)
    for fold in folds:
        fold["constant"] = metrics([dict(r, constant=.5) for r in fold["predictions"]], "constant")
    pooled["constant"] = metrics([dict(r, constant=.5) for r in rows], "constant")
    added = {r["seriesId"] for r in direct["rows"] if r["previousProbability"] is None}
    groups = {}
    for name, group in (("restored", [r for r in rows if r["seriesId"] in added]),
                        ("original", [r for r in rows if r["seriesId"] not in added])):
        groups[name] = {model: metrics(group, model) for model in ("map", "calibrated")}
    return {"format": "bo3-final-walk-forward-calibration-v1", "developmentOnly": True, "independent": False,
            "prospective": False, "activated": False, "sourceSha256": DIRECT, "referenceSha256": REFERENCE,
            "policySha256": direct["policyHash"], "fitPolicy": reference["policy"], "lineupBasis": direct["lineupBasis"],
            "codeSha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                           for p in (Path(__file__), Path(__file__).with_name("bo3_elo_shrinkage.py"))},
            "denominator": direct["denominator"], "evaluated": len(rows), "warmupEdition": folds[0]["id"],
            "folds": folds, "pooled": pooled, "groups": groups, "bootstrap": rules["bootstrap"],
            "upper95": paired_bounds(rows, rules)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("build", "verify"))
    mode = parser.parse_args().mode
    report = build()
    data = (json.dumps(report, indent=2, allow_nan=False) + "\n").encode()
    if mode == "build":
        with OUTPUT.open("xb") as out:
            out.write(data)
    else:
        assert OUTPUT.read_bytes() == data
    print(mode, report["evaluated"], report["pooled"], report["upper95"])
