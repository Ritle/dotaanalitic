import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_1win_1127656 import (
    BUILD, CUTOFF, IDS, PARENT, REPORT_SHA, SID, SLOTS,
    checked_page, digest, radiant_gap, read_pinned, rejected,
)

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


def synthetic_row(**changes):
    return dict(dict(match_id='123', leagueid='19917', series_id='25', start_time=CUTOFF-1000,
                     duration=900, slots=SLOTS, heroes=[1, 6, 12, 13, 14, 3, 5, 15, 16, 17],
                     tier='professional', game_mode=2, lobby_type=1, total=1), **changes)


def synthetic_page(*rows):
    body = json.dumps(dict(rows=rows, rowCount=len(rows)))
    return dict(body=body, sha256=digest(body.encode()), fetchedAt='2026-12-17T15:00:00Z')


class OneWinReserveTests(unittest.TestCase):
    def setUp(self):
        self.target = dict(matchId=IDS[1], seriesId=SID, startedAtUs=str((CUTOFF+1200)*10**6),
                           players=[dict(slot=k, heroId=h) for k, h in zip(SLOTS, range(1, 11), strict=True)])
        self.pool = checked_page(synthetic_page(synthetic_row()))
        self.builds = {IDS[1]: BUILD, '123': '6882'}

    def test_require_complete_provider_page_and_valid_prior_drafts(self):
        for bad in [dict(match_id=IDS[0]), dict(series_id=SID), dict(duration=1000), dict(start_time=CUTOFF-96*3600-1),
                    dict(total=2), dict(heroes=[1]*10), dict(slots=SLOTS[::-1]), dict(lobby_type=0),
                    dict(game_mode=1), dict(tier='excluded'), dict(series_id='0')]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                checked_page(synthetic_page(synthetic_row(**bad)))
        with self.assertRaises(ValueError):
            checked_page(synthetic_page(*[synthetic_row(total=2)]*2))
        with self.assertRaises(ValueError):
            checked_page(dict(synthetic_page(synthetic_row()), sha256='0'*64))

    def test_cross_league_swapped_sides_and_unknown_source(self):
        gap = radiant_gap(self.target, self.pool, self.builds, {})
        self.assertEqual(gap['matches']['123'], dict(heroPairs=[[3, 5]], seriesId='25', leagueId='19917',
                                                     build='6882', reason='different_build'))
        for unknown in (None, '', BUILD):
            with self.subTest(unknown=unknown), self.assertRaises(ValueError):
                radiant_gap(self.target, self.pool, dict(self.builds, **{'123': unknown}), {})

    def test_same_build_needs_both_clocks_strictly_before_first_start(self):
        self.builds['123'] = BUILD
        before = dict(parsedDateTime=CUTOFF-2, statsDateTime=CUTOFF-1)
        for incomplete in ({}, dict(parsedDateTime=CUTOFF-1), dict(before, statsDateTime=None), before):
            with self.subTest(clock=incomplete), self.assertRaises(ValueError):
                # Timely alternatives must halt the exclusion report.
                radiant_gap(self.target, self.pool, self.builds, {'123': incomplete})
        for key in before:
            boundary = dict(before, **{key: CUTOFF})
            result = rejected('123', self.builds, {'123': boundary}, CUTOFF)
            self.assertEqual((result['reason'], result['delaySeconds']), ('processed_too_late', 0))
        self.pool['123']['completedAtUs'] = str(CUTOFF * 10**6)
        with self.assertRaises(ValueError):
            radiant_gap(self.target, self.pool, self.builds, {'123': dict(before, statsDateTime=CUTOFF+1)})

    def test_cross_event_alternative_and_initial_plan_replayed_separately(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-1win-1127656-readiness.json', REPORT_SHA)
        self.assertEqual(r['explorer']['leagues'], {'19917': 39, '20009': 33})
        self.assertEqual(r['requiredDonors']['8927998383']['build'], '6882')
        self.assertEqual(r['requiredDonors']['8929260132']['delaySeconds'], 4550116)
        gap = r['necessaryPairGap']
        self.assertEqual((gap['target'], gap['eligible']), (IDS[1], 0))
        self.assertEqual({m for m, g in gap['matches'].items() if g['build'] != BUILD},
                         {'8924695153', '8927232410', '8927998383'})
        cross = gap['matches']['8930200713']
        self.assertEqual((cross['leagueId'], cross['heroPairs'], cross['delaySeconds']), ('19917', [[30, 90]], 4550148))
        self.assertEqual(r['historicalSeriesIdsMissingFromGuard'], ['1127601'])

    def test_no_outcomes_or_partial_admission_and_reserve_remains_a_plan(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-1win-1127656-readiness.json', REPORT_SHA)
        parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
        self.assertEqual(r['inputs']['parent'], PARENT)
        self.assertEqual(r['verifiedCommon'], parent['verifiedCommon'])
        self.assertEqual((r['calibrationMapsAdded'], r['remainingMaps'], r['frozenH2Maps']), (0, 4, 0))
        reserve = r['reserve']
        self.assertEqual(reserve['status'], 'drafts_only_unverified')
        self.assertEqual(reserve['neededForPairs'], ['8928851109', '8929124210', '8929156216'])
        self.assertFalse(set(IDS + reserve['mapIds']).intersection(row['matchId'] for row in parent['rows']))
        self.assertFalse(any(r[k] for k in ('trainingPerformed', 'targetOutcomesIncluded',
                                           'independentEvaluation', 'scoringPerformed', 'deployable')))
        for name in ('winner', 'teamAWon', 'radiantWin', 'playerId', 'accountId', 'bytesBase64', 'rawBody'):
            self.assertNotIn(name, json.dumps(r))
