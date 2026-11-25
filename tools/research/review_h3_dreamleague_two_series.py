"""Extend the frozen development audit with replay headers for two DreamLeague series."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import audit_sources, digest, index, load_sources, observations, PINS
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_late_pilot_builds import captured_header, read_pinned, require

BASE = ('docs/evidence/s3-04-h3-expansion.json', '0f1d407b6f0806e8713ece0490829e6fda76fcca1455b33629173b0204899451')
CAPTURE = ('.tools/h3-dlseries-receipts-r1.json', '019dd852effb8df3a0b3bff9336ef0c27ff02baf9705357726ba433478ec2ac0')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-two-series.json')


def record_evidence(existing, key, value):
    if key in existing:
        require(existing[key] == value, 'Conflicting archived evidence for ' + key)
    existing[key] = value


def changed_coverage(before, after):
    require(before.keys() == after.keys(), 'Development cohort changed')
    gained = []
    for mid, original in before.items():
        current = after[mid]
        require((original['series'], original['window']) == (current['series'], current['window']),
                'Development series or window changed')
        require(not original['complete'] or current['complete'], 'Previously covered draft lost evidence')
        if current['complete'] and not original['complete']:
            gained.append(mid)
    return sorted(gained)


def review():
    base = read_pinned(*BASE)
    receipts = read_pinned(*CAPTURE)
    sources = load_sources()
    require(digest(PINS.read_bytes()) == base['sourcePinsSha256'], 'Base source manifest changed')
    maps = index(sources['history']['maps'])
    builds, clocks = observations(sources)
    headers = {}
    historical_clocks = {}
    for mid, receipt in receipts.items():
        if mid.isdecimal():
            header = captured_header(mid, maps[mid], receipt)
            headers[mid] = header
            if header['serverBuild'] is not None:
                record_evidence(builds, mid, header['serverBuild'])
    for key, receipt in receipts.items():
        if key.isdecimal():
            continue
        mid = key.removeprefix('stratz-')
        require(key == 'stratz-' + mid and mid in headers and builds.get(mid) == '6790',
                'Historical projection is detached from the selected build')
        clock = clock_row(maps[mid], receipt, True, league=19696, version=187)
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})
        historical_clocks[mid] = clock

    current = audit_sources(sources, builds, clocks)
    before = {row['id']: row for row in base['maps']}
    after = {row['id']: row for row in current['maps']}
    gained = changed_coverage(before, after)
    groups = []
    for group in base['partiallyCoveredSeries']:
        key = group['series']
        missing = {r['matchId'] for r in group['missing']}
        members = sorted(set(group['alreadyCovered']) | missing)
        require(missing <= headers.keys(), 'Missing a requested target header')
        provider, series_id = json.loads(key)
        actual = {m['matchId'] for m in sources['meta']
                  if m['seriesProvider'] == provider and m['sourceSeriesId'] == series_id}
        require(actual == set(members), 'Incomplete series membership')
        drafts = []
        for mid in members:
            row = after[mid]
            history = [maps[i] for i in row['timely']]
            context = coverage(history, maps[mid])
            require(row['series'] == key and row['window'] == 'validation'
                    and row['context'] == context['covered'], 'Draft differs from corpus audit')
            drafts.append(dict(matchId=mid, cutoffAtUs=maps[mid]['startedAtUs'], serverBuild=row['build'],
                               clientDelta=row['client'], catalogueRevision=row['revision'], context=context,
                               before=before[mid]['complete'], complete=row['complete']))
        groups.append(dict(seriesKey=key, maps=drafts, wholeSeriesCovered=all(r['complete'] for r in drafts)))

    return dict(format='h3-dreamleague-two-series-v1', inputs=dict([BASE, CAPTURE]),
                scope='exposed_development_only', sourcePinsSha256=base['sourcePinsSha256'],
                targetSeries=groups, headers=headers, historicalClocks=historical_clocks,
                newlyCoveredMaps=gained, windows={w: dict(before=base['windows'][w]['complete'],
                after=stats['complete']) for w, stats in current['windows'].items()},
                strictEligibleMaps=current['strictEligibleMaps'], trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    result = review()
    if parser.parse_args().mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False) + '\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Frozen two-series audit differs')
    print(json.dumps(result['windows']))
