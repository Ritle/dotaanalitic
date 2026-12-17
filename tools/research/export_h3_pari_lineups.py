"""Read the discovery cache as the service user. Export only the PARI research projection."""
import json
from pathlib import Path
import sys
import time

from collect_h3_replay_batch import canonical, digest, require
from h3_discovery_admission import verified_map
from run_h3_discovery import candidates, registry_guard, source_membership, utc_now

LEAGUE = '20395'
SCOPE = dict(start=1792368000, end=1793739600)
CONTROL = {'1161529', '1161942', '1162416', '1162593'}
EXTRA = {'1161826', '1162953', '1161737'}


def project(game, row, mid, record):
    require(str(game['leagueid']) == LEAGUE and str(game['series_id']) == row['series']
            and str(game['match_id']) == mid and game['game_mode'] == 2
            and game['series_type'] == row['seriesType']
            and sorted([game['radiant_team_id'], game['dire_team_id']]) == row['teams'],
            'Wrong PARI map or teams')
    players = sorted(game['players'], key=lambda p: p['player_slot'])
    require([p['player_slot'] for p in players] == [*range(5), *range(128, 133)]
            and all(type(p['account_id']) is int and 0 < p['account_id'] < 4294967295
                    and type(p['hero_id']) is int and p['hero_id'] > 0 for p in players)
            and len({p['account_id'] for p in players}) == len({p['hero_id'] for p in players}) == 10,
            'Invalid PARI lineup')
    return dict(matchId=mid, startedAtUs=record['match']['startedAtUs'], receipt=record['match']['receiptSha256'],
                replay=record['replaySha256'], build=record['serverBuild'],
                teams=[str(game['radiant_team_id']), str(game['dire_team_id'])],
                players=[[str(p['account_id']), p['hero_id']] for p in players])


def export(state):
    queue = json.loads((state / 'queue.json').read_bytes())
    progress = json.loads((state / 'progress.json').read_bytes())
    sha = queue['sources'][LEAGUE]['bracketSha256']
    bracket = json.loads((state / 'brackets' / (sha + '.json')).read_bytes())
    require(digest(bracket) == sha and str(bracket['info']['league_id']) == LEAGUE, 'Bracket differs')
    native = candidates(bracket, LEAGUE, SCOPE, time.time())
    selected = {r['series']: r for r in queue['series'] if r['series'] in CONTROL | EXTRA}
    guard = registry_guard(selected)
    require(set(guard['eligible']) == CONTROL | EXTRA, 'Incomplete or reserved PARI series')
    groups = {}
    for sid, row in selected.items():
        membership = source_membership(bracket, row['maps'], sid, check_score=True)
        require(row['contextStatus'] == 'contextVerified' and membership['status'] == 'complete_map_list'
                and membership['sourceMapIds'] == row['maps'] and all(row[k] == v for k, v in native[sid].items()),
                'Incomplete PARI evidence')
        records = progress[digest(native[sid])]
        groups[sid] = [project(verified_map(state, mid, records[mid]), row, mid, records[mid]) for mid in row['maps']]
    return dict(format='h3-pari-lineups-v1', league=LEAGUE, selectedAt=utc_now(), bracketSha256=sha,
                guard=guard, groups=groups)


if __name__ == '__main__':
    sys.stdout.buffer.write(canonical(export(Path.cwd())))
