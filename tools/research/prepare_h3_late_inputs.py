"""Build the bounded, label-free H2 projection for the private discovery worker."""
from collections import defaultdict
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE, PROFILE_ORDER, BASE_FEATURES, micros, project_history
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_series_requests import EVENTS
from review_h3_late_epl import PRIOR
from review_h3_late_pilot_builds import read_pinned

CALIBRATION = (EVIDENCE / 's3-04-h3-ewc-six-bo2-calibration-extension.json',
               '052eac7a6d29e91c632c3a45c3d5cc452c129e73ca57888a666293384ce2820d')
WINDOW = 'development_test'


def bundle_bridge():
    # Use the same feature builder as the prior table, without installing packages on the server.
    code = """const vite = require.resolve('vite', {paths:['./apps/web']});
    const esbuild = require(require.resolve('esbuild', {paths:[vite]}));
    const build = esbuild.buildSync({entryPoints:[process.argv[1]], platform:'node', format:'esm',
      target:'node22', write:false, bundle:true, minify:true});
    process.stdout.write(build.outputFiles[0].contents);"""
    return subprocess.check_output(['node', '-e', code, str(BRIDGE)], timeout=60)


def prepare(leagues, features_path, kernel):
    prior = read_pinned(*PRIOR)
    cal = read_pinned(*CALIBRATION)
    pins = read_pinned(PINS, prior['revised']['inputs'][PINS.name])

    def source(name):
        return read_pinned(Path(pins[name]['path']), pins[name]['sha256'])

    h2 = source('h2')
    features_sha = h2['artifacts']['features']['sha256']
    features = index(read_pinned(features_path, features_sha)['rows'])
    history = index(source('history')['maps'])
    meta = index(source('meta'))
    events = {r['leagueId']: str(r['providerLeagueId']) for r in read_pinned(*EVENTS)['events']}
    floors = source('floors')
    window, = [w for w in floors['windows'] if w['name'] == WINDOW]
    orders = prior['featureOrder']
    require(orders == cal['featureOrder'] and orders['H2'] == h2['featureOrder'] == list(BASE_FEATURES)
            and orders['H3WithProfiles'] == orders['H3'] + list(PROFILE_ORDER)
            and prior['revised']['common'] == dict(maps=35, wholeSeries=16)
            and h2['evaluationBasis'] == 'conditional_previously_exposed_development'
            and not any(h2[k] for k in ('syntheticOnly', 'independentTest', 'deployable'))
            and len(index(h2['rows'])) == len(h2['rows']), 'Invalid frozen research cohort')
    excluded = {r['matchId'] for r in cal['rows'] + prior['rows']}
    excluded_series = {r['seriesKey'] for r in cal['rows'] + prior['rows']}
    groups = defaultdict(list)
    for r in h2['rows']:
        if r['seriesKey']:
            groups[r['seriesKey']].append(r)
    allowed = {}
    for key, group in sorted(groups.items()):
        if key in excluded_series or not all(r['nominalWindow'] == WINDOW and r['pairedEligible'] for r in group):
            continue
        league = events.get(meta[group[0]['matchId']]['leagueId'])
        if league not in leagues:
            continue
        provider, sid = json.loads(key)
        require(provider == 'opendota' and sid not in allowed, 'Unknown native series')
        rows = []
        for r in sorted(group, key=lambda x: (x['startedAt'], x['matchId'])):
            mid = r['matchId']
            m, match = meta[mid], history[mid]
            feature = features[mid]['feature']
            start = micros(r['startedAt'])
            require(mid not in excluded and m['sourceSeriesId'] == match['seriesId'] == sid
                    and events[m['leagueId']] == league and m['seriesProvider'] == provider and m['lobbyType'] == '1'
                    and match['isPro'] is True and r['teamASide'] in ('radiant', 'dire')
                    and micros(window['from']) <= start < micros(window['until'])
                    and start == int(match['startedAtUs']) == micros(m['startedAt'])
                    and feature['status'] == 'computed_research_only' and not feature['syntheticOnly']
                    and feature['scenario']['targetMatchId'] == mid and int(feature['scenario']['cutoffAtUs']) == start
                    and r['inputs'][orders['H2'][0]] == r['eloLogit']
                    and r['inputs'][orders['H2'][1]] == feature['feature'], 'H2 inputs differ: ' + mid)
            sides = [sorted((p['accountId'], p['heroId']) for p in feature['scenario'][team])
                     for team in ('teamA', 'teamB')]
            if r['teamASide'] == 'dire':
                sides.reverse()
            require(len({account for side in sides for account, _ in side}) == 10
                    and all(sorted(hero for _, hero in side) == sorted(p['heroId'] for p in match['players']
                            if (p['slot'] < 128) == (i == 0)) for i, side in enumerate(sides)), 'H2 draft differs')
            rows.append(dict(matchId=mid, startedAt=r['startedAt'], teamASide=r['teamASide'],
                             lineupSha256=fingerprint(sides), h2=[r['inputs'][k] for k in orders['H2']]))
        allowed[sid] = dict(seriesKey=key, league=league, maps=rows)
    # Numeric parity on the previous cohort also checks the bundled JS runtime before shipping.
    common, donors = [], {}
    for row in prior['rows']:
        match = history[row['matchId']]
        sides = [sorted(p['heroId'] for p in match['players'] if (p['slot'] < 128) == radiant)
                 for radiant in (row['teamASide'] == 'radiant', row['teamASide'] != 'radiant')]
        donors.update({mid: project_history(history[mid]) for mid in row['historyIds']})
        common.append(dict(matchId=row['matchId'], teamA=sides[0], teamB=sides[1],
                           historyIds=row['historyIds'], h2=row['inputs'][:2], profiles=row['inputs'][6:]))
    request = canonical(dict(history=donors, common=common, h2Order=orders['H2'], profileOrder=PROFILE_ORDER))
    result = json.loads(subprocess.check_output(['node', str(kernel)], input=request, timeout=60))
    require(result['orders'] == orders and all(a['inputs'] == b['inputs'] and a['historyCoverage'] == b['historyCoverage']
            for a, b in zip(prior['rows'], result['rows'], strict=True)), 'Bundled kernel failed late parity')
    return dict(format='h3-late-source-v1', rows=prior['rows'], featureOrder=orders, allowed=allowed,
                minimumMaps=floors['sampleFloors']['developmentTestMaps'],
                minimumSeries=floors['sampleFloors']['developmentTestSeries'],
                inputs=dict(prior=PRIOR[1], calibration=CALIBRATION[1], h2=pins['h2']['sha256'], features=features_sha,
                            pins=digest(PINS.read_bytes()), events=EVENTS[1], kernel=digest(kernel.read_bytes())))
