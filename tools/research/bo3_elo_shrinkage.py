"""Walk-forward development comparison on previously exposed BO3 editions."""
import argparse
from datetime import date, timedelta
import hashlib
import json
import math
from pathlib import Path

EVIDENCE = Path(__file__).resolve().parents[2] / "docs" / "evidence"
OUTPUT = EVIDENCE / "s3-09-bo3-elo-shrinkage.json"
FILES = {
    "s3-09-bo3-calibration-diagnostic": "4289b7541d03fb6066712a052b77f15af6c060f1f9e579adef8233777d4176be",
    "s3-01-e1-warmup-apply": "8dff4eac324903554cb097e2077ce20d5231327874a93e20d31d1df04d879093",
}
# Reviewed main-event calendar days in docs/S3_09_SERIES_INDEPENDENT_SCOPE.md.
WALLACHIA = {"17891": ("2025-03-08", "2025-03-16"), "18058": ("2025-04-19", "2025-04-27"),
             "18358": ("2025-06-21", "2025-06-29")}


def load(name, digest):
    blob = (EVIDENCE / (name + ".json")).read_bytes()
    if hashlib.sha256(blob).hexdigest() != digest:
        raise ValueError(f"Changed input: {name}")
    return json.loads(blob)


def probability(delta, slope):
    return 1 / (1 + 10 ** (-delta * slope / 400))


def fit(rows):
    if not rows or not any(r["eloDifference"] != 0 for r in rows):
        return None

    # The omitted factor ln(10)/400 is positive; only the derivative's sign matters.
    def gradient(slope):
        return math.fsum(r["eloDifference"] * (probability(r["eloDifference"], slope) - r["teamAWon"]) for r in rows)

    if gradient(1) <= 0:
        return 1.0
    if gradient(0) >= 0:
        return 0.0
    lower, upper = 0.0, 1.0
    for _ in range(60):
        mid = (lower + upper) / 2
        if gradient(mid) < 0:
            lower = mid
        else:
            upper = mid
    return (lower + upper) / 2


def metrics(rows, key):
    if not rows:
        return None
    values = [(r[key], int(r["teamAWon"])) for r in rows]
    n = len(values)
    ties = sum(p == 0.5 for p, _ in values)
    correct = sum(p != 0.5 and (p > 0.5) == bool(y) for p, y in values)
    gaps = [0.] * 5
    losses = []
    for p, y in values:
        gaps[min(4, int(5 * p))] += p - y
        clipped = max(1e-15, min(1 - 1e-15, p))
        losses.append(-math.log(clipped) if y else -math.log1p(-clipped))
    return {"n": n, "correct": correct, "ties": ties, "accuracy": correct / (n - ties) if n > ties else None,
            "brier": math.fsum((p - y)**2 for p, y in values) / n, "logLoss": math.fsum(losses) / n,
            "signedBias": math.fsum(p - y for p, y in values) / n, "ece": math.fsum(map(abs, gaps)) / n}


def date_window(first, last):
    # UTC day bounds conservatively separate tournaments; training must end strictly before the test opens.
    start = date.fromisoformat(first[:10])
    end = date.fromisoformat(last[:10]) + timedelta(days=1)
    assert end > start
    return start.isoformat(), end.isoformat()


def walk(editions):
    folds, scored = [], []
    for target in sorted(editions, key=lambda e: (e["startDay"], e["id"])):
        earlier = sorted((e for e in editions if e["endExclusive"] < target["startDay"]), key=lambda e: e["startDay"])
        training = [r for e in earlier for r in e["rows"]]
        slope = fit(training)
        predicted = []
        if slope is not None:
            for row in target["rows"]:
                delta = row["eloDifference"]
                predicted.append({**row, "map": probability(delta, 1), "calibrated": probability(delta, slope)})
        fold = {k: v for k, v in target.items() if k != "rows"}
        fold.update(trainingEditions=[e["id"] for e in earlier], trainingSeries=len(training), slope=slope,
                    eligible=len(target["rows"]), missingInputsOrLabels=target["denominator"] - len(target["rows"]),
                    reason=None if predicted else "NO_EARLIER_INFORMATIVE_SERIES" if slope is None else "NO_ELIGIBLE_TARGET",
                    predictions=predicted, map=metrics(predicted, "map"), calibrated=metrics(predicted, "calibrated"))
        folds.append(fold)
        scored.extend(predicted)
    return folds, {key: metrics(scored, key) for key in ("map", "calibrated")}


def build():
    diagnostic = load("s3-09-bo3-calibration-diagnostic", FILES["s3-09-bo3-calibration-diagnostic"])
    sources = {**FILES, **{"s3-09-" + k: h for k, h in diagnostic["sources"].items()}}
    dev = load("s3-09-bo3-midpoint-development", sources["s3-09-bo3-midpoint-development"])
    clocks = load("s3-01-e1-warmup-apply", FILES["s3-01-e1-warmup-apply"])["outcomes"]
    assert all(m["status"] == "verified" for m in clocks)
    by_map = {m["matchId"]: m for m in clocks}
    assert len(by_map) == len(clocks)
    seen_series, seen_maps = set(), set()

    def row(series, delta, won, maps):
        assert series not in seen_series and maps and len(set(maps)) == len(maps) and seen_maps.isdisjoint(maps)
        assert type(won) is bool and math.isfinite(delta)
        seen_series.add(series)
        seen_maps.update(maps)
        return {"seriesId": series, "eloDifference": delta, "teamAWon": won}

    start, end = date_window(min(m["startedAt"] for m in clocks), max(m["completedAt"] for m in clocks))
    initial = []
    for r in dev["rows"]:
        if r["eloDifference"] is not None:
            assert all(m in by_map for m in r["mapIds"])
            initial.append(row(r["seriesKey"].removeprefix("opendota:"), r["eloDifference"], r["teamAWon"], r["mapIds"]))
    editions = [{"id": dev["leagueId"], "startDay": start, "endExclusive": end,
                 "denominator": dev["denominator"], "rows": initial}]
    for slug in ("wallachia", "four-edition"):
        prefix = "s3-09-" + slug + "-bo3-"
        reg = load(prefix + "registration", sources[prefix + "registration"])
        terminal = load(prefix + "terminal-assessment", sources[prefix + "terminal-assessment"])
        assert terminal["registrationSha256"] == sources[prefix + "registration"]
        labels = {l["seriesId"]: l for l in terminal["labels"]}
        assert len(labels) == len(terminal["labels"]) and set(labels) == {r["seriesId"] for r in reg["rows"] if r["included"]}
        for league in reg["window"]["editionIds"]:
            if slug == "wallachia":
                first, last = WALLACHIA[league]
            else:
                calendar = reg["window"]["editions"][league]
                first, last = calendar["from"], calendar["until"]
            start, end = date_window(first, last)
            targets = [r for r in reg["rows"] if r["edition"] == league]
            ready = []
            for r in targets:
                if r["included"] and labels[r["seriesId"]]["status"] == "verified":
                    assert start <= r["cutoffAt"][:10] < end
                    label = labels[r["seriesId"]]
                    assert {m["mapId"] for m in label["maps"]} == set(r["mapIds"])
                    assert all(start <= m["startedAt"][:10] <= m["completedAt"][:10] < end for m in label["maps"])
                    ready.append(row(r["seriesId"], r["eloDifference"], label["teamAWon"], r["mapIds"]))
            editions.append({"id": league, "startDay": start, "endExclusive": end, "denominator": len(targets), "rows": ready})
    assert len(editions) == len(diagnostic["byEdition"]) == len({e["id"] for e in editions})
    for e in editions:
        baseline = metrics([{**r, "p": probability(r["eloDifference"], 1)} for r in e["rows"]], "p")
        reference = diagnostic["byEdition"][e["id"]]
        assert baseline["n"] == reference["n"]
        for k in ("brier", "logLoss", "ece"):
            assert abs(baseline[k] - reference["models"]["map"][k]) < 1e-12
    folds, pooled = walk(editions)
    return {"format": "exposed-bo3-elo-shrinkage-v1", "independent": False, "deployable": False, "sources": sources,
            "policy": "Minimize unweighted whole-series log loss, 0 <= slope <= 1, zero intercept. Refit only on completed earlier editions. Reconstructed first-map lineups, historical outcome availability assumed.",
            "denominator": sum(e["denominator"] for e in editions), "eligible": len(seen_series),
            "folds": folds, "pooled": pooled}


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("mode", choices=["build", "verify"])
    args = cli.parse_args()
    report = build()
    data = (json.dumps(report, indent=2, allow_nan=False) + "\n").encode()
    if args.mode == "build":
        with OUTPUT.open("xb") as target:
            target.write(data)
    else:
        assert OUTPUT.read_bytes() == data
    print(args.mode, report["pooled"], hashlib.sha256(data).hexdigest())
