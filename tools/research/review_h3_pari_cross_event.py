"""Audit missing same-side hero pairs. Read only cached, previously exposed development data."""
import argparse
from collections import Counter
from datetime import datetime, timezone
from hashlib import sha256
from itertools import combinations
import json
from pathlib import Path

from collect_h3_replay_batch import digest, require
from review_h3_ewc_clocks import processed_before

REPORT = Path('docs/evidence/s3-04-h3-pari-cross-event.json')
PROJECTION = '2f1357d9d613866f4203d1b59cf22f559d894cba345ff87372862d2dd03fd8c6'
PAGE = '6448c88c449068e2906f83b791305467ca3e91c01ec793f42a605d993ca5a2d0'
OUTSIDE_SHA = '16ca822aa803e32ac333606e685462b9b6c065171cd5f46b0ae1612cba4b4ce6'
BUILD = '6969'
# Distinct inventory map IDs in the interval minus IDs in the verified PARI queue.
OUTSIDE = """9064215798 9064337890 9064490683 9064682750 9064729742 9064799451
9065555160 9065559054 9065623984 9065633656 9065710147 9065730644 9065785447
9066936100 9067007060 9067078024 9067149165""".split()
START_ID, END_ID = '9063495955', '9067177642'


def read(path, expected=None):
    raw = path.read_bytes()
    checksum = sha256(raw).hexdigest()
    require(expected is None or checksum == expected, 'Changed source: ' + path.name)
    return json.loads(raw), checksum


def project(row):
    return dict(league=str(row['leagueid']), series=str(row['series_id']), start=row['start_time'],
                end=row['start_time'] + row['duration'],
                teams=sum(type(row.get(side + '_team_id')) is int and row[side + '_team_id'] > 0
                          for side in ('radiant', 'dire')))


def sources(cache):
    screen, _ = read(cache / 'pari-screen.json', PROJECTION)
    page, _ = read(cache / ('pro-' + END_ID + '.json'), PAGE)
    rows = {str(m['match_id']): m for m in page}
    require(len(rows) == len(page) == 100 and min(rows) < START_ID and max(rows) < END_ID, 'Discovery page differs')
    known = {mid for mid in screen['maps'] if START_ID <= mid <= END_ID}
    require(len(known) == 18 and known.isdisjoint(OUTSIDE) and known - {END_ID} <= rows.keys()
            and {mid for mid in rows if mid >= START_ID} <= known | set(OUTSIDE), 'Unreviewed map')
    other = {}
    for mid in OUTSIDE:
        if mid in rows and (rows[mid]['leagueid'] == 20395 or rows[mid]['start_time'] + rows[mid]['duration']
                            >= int(screen['maps'][END_ID]['start']) // 10**6):
            other[mid] = dict(project(rows[mid]), source='proMatches')
            continue
        detail, checksum = read(cache / ('opendota-' + mid + '.json'))
        require(str(detail['match_id']) == mid and (mid not in rows or project(rows[mid]) == project(detail)),
                'OpenDota metadata mismatch')
        other[mid] = dict(project(detail), source='matches', receiptSha256=checksum,
                          tier=detail['league']['tier'], lobby=detail['lobby_type'], mode=detail['game_mode'])
    return dict(pari=screen, outside=other, proPageSha256=PAGE, projectionSha256=PROJECTION)


def disposition(row, cutoff):
    require(type(row['start']) is int and type(row['end']) is int and 0 < row['start'] < row['end'],
            'Invalid discovery timestamps')
    if row['league'] == '20395':
        return 'sameEventOutsideVerifiedQueue'
    if row['end'] * 10**6 >= cutoff:
        return 'notCompletedBeforeSeries'
    if row.get('tier') not in ('professional', 'premium') or row.get('lobby') != 1:
        return 'notVerifiedPro'
    if not row['series'].isdecimal() or int(row['series']) == 0 or row['teams'] != 2:
        return 'missingSeriesOrTeams'
    return 'needsMembershipAndReplayCheck'


def pairs(heroes):
    require(len(heroes) == 10 and len(set(heroes)) == 10 and all(type(h) is int and h > 0 for h in heroes),
            'Invalid hero lineup')
    return [set(combinations(sorted(side), 2)) for side in (heroes[:5], heroes[5:])]


def screen_series(maps, sid, targets):
    cutoff = int(maps[targets[0]]['start'])
    require(len(set(targets)) == len(targets) and all(maps[k]['series'] == sid and maps[k]['build'] == BUILD
            and int(maps[k]['start']) >= cutoff for k in targets), 'Series differs')
    groups = {'timely': [], 'late': [], 'unchecked': []}
    by_map = {}
    for mid, donor in sorted(maps.items()):
        if donor['series'] == sid or donor['build'] != BUILD or 'end' not in donor:
            continue
        if not int(donor['start']) < int(donor['end']) < cutoff:
            continue
        clock = donor.get('clock')
        if clock is None:
            status = 'unchecked'
        else:
            require(clock['gameVersionId'] == 190 and all(type(clock[k]) is int and
                    clock[k] * 10**6 >= int(donor['end']) for k in ('parsedDateTime', 'statsDateTime')),
                    'Invalid processing time or version')
            status = 'timely' if processed_before(clock, cutoff) else 'late'
        groups[status].append(mid)
        by_map[mid] = set.union(*pairs(donor['heroes']))
    gaps = []
    for mid in targets:
        oldest = int(maps[mid]['start']) - 90 * 86400 * 10**6
        for side, wanted in zip(('radiant', 'dire'), pairs(maps[mid]['heroes']), strict=True):
            matches = {key: [k for k in ids if int(maps[k]['start']) >= oldest and wanted & by_map[k]]
                       for key, ids in groups.items()}
            if matches['timely']:
                continue
            late = []
            for k in matches['late']:
                clock = maps[k]['clock']
                ready = max(clock['parsedDateTime'], clock['statsDateTime']) * 10**6
                late.append(dict(matchId=k, delaySeconds=(ready-cutoff)//10**6,
                                 heroPairs=[list(pair) for pair in sorted(wanted & by_map[k])]))
            gaps.append(dict(matchId=mid, side=side, uncheckedCandidates=matches['unchecked'],
                             late=late, blockedEvenIfUncheckedTimely=not matches['unchecked']))
    return dict(cutoffAt=datetime.fromtimestamp(cutoff//10**6, timezone.utc).isoformat(),
                history=groups, missingAllyPairs=gaps,
                blockedByAllyCoverage=any(g['blockedEvenIfUncheckedTimely'] for g in gaps))


def audit(data):
    screen = data['pari']
    require(digest(screen) == PROJECTION and data['projectionSha256'] == PROJECTION
            and data['proPageSha256'] == PAGE and sorted(data['outside']) == OUTSIDE
            and digest(data['outside']) == OUTSIDE_SHA,
            'Unpinned screening inputs')
    results = {}
    for sid, ids in screen['targets'].items():
        cutoff = int(screen['maps'][ids[0]]['start'])
        external = {mid: disposition(detail, cutoff) for mid, detail in data['outside'].items()}
        results[sid] = dict(screen_series(screen['maps'], sid, ids), outsideCounts=dict(Counter(external.values())),
                            possibleExternal=[mid for mid, reason in external.items() if reason == 'needsMembershipAndReplayCheck'])
    return dict(format='h3-pari-cross-event-screen-v1', scope='previously_exposed_development_only',
                build=BUILD, inventoryRangeInclusive=[START_ID, END_ID], reviewedInventoryIds=35,
                proPage='https://api.opendota.com/api/proMatches?less_than_match_id=' + END_ID,
                inputs=data, series=results, admittedMaps=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, help='Reconstruct from the original private cache')
    parser.add_argument('--output', type=Path, help='New file, never overwrite a prior report')
    args = parser.parse_args()
    if args.cache:
        report = audit(sources(args.cache))
    else:
        prior, _ = read(REPORT)
        report = audit(prior['inputs'])
        require(report == prior, 'Published analysis differs')
    if args.output:
        with args.output.open('xb') as f:
            f.write((json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + '\n').encode())
    print(json.dumps(dict(sha256=digest(report), series={k: dict(outside=r['outsideCounts'],
        blocked=r['blockedByAllyCoverage']) for k, r in report['series'].items()})))
