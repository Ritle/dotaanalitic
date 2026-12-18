"""Fail closed on H3 summer calibration packets without independent OpenDota evidence."""
import json

from build_h3_development_tables import DAY_US
from review_h3_late_pilot_builds import read_pinned, require


def source_calendar():
    # The calendar audit also uses the frozen 1win replay, which imports the row builder.
    import review_h3_calendar_coverage as cal
    page = read_pinned(cal.WORK/'calendar.json', cal.PAGE_SHA)
    leagues, games = cal.calendar(cal.explorer_rows(page, cal.query()))
    inventory = read_pinned(cal.EVIDENCE/'s3-04-h3-tier1-calibration-extension.json', cal.INVENTORY)
    for game in games.values():
        if game['league'] in cal.EDITIONS:
            node = inventory['inventory'].get(game['series'])
            game['valveMaps'] = node['maps'] if node and node['league'] == game['league'] else []
    return leagues, games


def confirmed_game(mid, leagues, games):
    game = games.get(mid)
    require(game and game['series'] and type(game['lobby']) is int and game['lobby'] == 1
            and type(game['mode']) is int and game['mode'] == 2
            and leagues.get(game['league'], {}).get('tier') in ('professional','premium')
            and ('valveMaps' not in game or mid in game['valveMaps']),
            f'Unconfirmed professional league or map {mid}')
    return game


def check_history(mid, sid, cutoff, leagues, games):
    game = confirmed_game(mid, leagues, games)
    require(game['series'] != sid
            and cutoff - 90 * DAY_US <= game['start'] * 10**6 < game['end'] * 10**6 < cutoff,
            f'Invalid calibration history window {mid}')
    return game


def check_packet_map(mid, packet, game, *, history):
    # Only game-facing league IDs are comparable here. Catalogue FK values are local.
    require(packet.get('matchId') == mid and packet.get('seriesId') == game['series']
            and packet.get('leagueId', game['league']) == game['league']
            and packet.get('startedAtUs') == str(game['start'] * 10**6)
            and packet.get('isPro', not history) is True
            and (not history or packet.get('completedAtUs') == str(game['end'] * 10**6)),
            f'Packet differs from calibration calendar {mid}')


def check_series(rows, maps, leagues, games):
    ids = [row['matchId'] for row in rows]
    require(ids, 'Missing calibration targets')
    first = confirmed_game(ids[0], leagues, games)
    sid, cutoff = first['series'], first['start'] * 10**6
    key = json.dumps(['opendota',sid], separators=(',',':'))
    expected = sorted((mid for mid, g in games.items() if g['series'] == sid), key=lambda k: games[k]['start'])
    require(ids == expected == first.get('valveMaps', expected), f'Incomplete or reordered calibration series {sid}')
    for row in rows:
        mid, history = row['matchId'], row['historyIds']
        require(row['seriesKey'] == key and row['featureHistoryCutoffAtUs'] == str(cutoff)
                and history and len(history) == len(set(history)), f'Invalid calibration dependencies {mid}')
        check_packet_map(mid, maps[mid], confirmed_game(mid, leagues, games), history=False)
        for hid in history:
            check_packet_map(hid, maps[hid], check_history(hid, sid, cutoff, leagues, games), history=True)
