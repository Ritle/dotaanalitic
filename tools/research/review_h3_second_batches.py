"""Replay the six bracket-screened H3 development series from pinned local receipts."""
import argparse
from collections import defaultdict
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, load_sources
from plan_h3_bracket_requests import BRACKETS, FIRST, LOCATORS, covered_map_count
from plan_h3_series_requests import LATEST, observations_through_dreamleague
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require

PLAN = ('docs/evidence/s3-04-h3-bracket-request-plan.json',
        '36a082c5d45504ffbe1f372410f81c226ef8e43b62cfc0eb8bd49260b16f6cda')
RECEIPTS = ('.tools/h3-second-batches-receipts.json',
            '1c23aa52f2f307c89ec9b39ee6fe86840b3e51bc927ca93f5182b5a3f4bc8437')
REPORT = Path('docs/evidence/s3-04-h3-second-batches.json')


def bracket_totals(rows, membership):
    groups = defaultdict(lambda: defaultdict(set))
    ready = set()
    for mid, row in rows.items():
        groups[row['window']][row['series']].add(mid)
        if row['complete']:
            ready.add(mid)
    return {w:covered_map_count(series, membership, ready) for w, series in groups.items()}


def run():
    pins = (PLAN, RECEIPTS, FIRST, LATEST, LOCATORS, BRACKETS)
    queue, receipts, first, latest, locators, brackets = [read_pinned(*p) for p in pins]
    require(queue['sourcePinsSha256'] == first['sourcePinsSha256'] == latest['sourcePinsSha256']
            == digest(PINS.read_bytes()), 'Source set changed')
    sources = load_sources()
    builds, clocks = observations_through_dreamleague(sources, latest, first)
    baseline = {w:v['frozen'] for w,v in queue['windows'].items()}
    report, before, after = review_batches(
        queue, receipts, sources, builds, clocks, locators, brackets.values(), baseline, dict(pins),
        report_format='h3-second-series-batches-v1', check_score=True)
    membership = queue['membership']
    for target in report['targetSeries']:
        actual = target['valveMembership']
        require(actual['status'] == 'complete_map_list' and actual == membership[target['seriesKey']],
                'Selected series differs from the screened Valve node')
    initial = bracket_totals(before, membership)
    require(initial == {w:v['bracketConfirmed'] for w,v in queue['windows'].items()}, 'Bracket baseline differs')
    final = bracket_totals(after, membership)
    for window, counts in report['windows'].items():
        counts.update(bracketBefore=initial[window], bracketAfter=final[window])
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    args = parser.parse_args()
    result = run()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published second batch differs')
    print(json.dumps(result['windows']))
