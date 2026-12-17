from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from export_h3_pari_lineups import project
from review_h3_pari_recovery import delta, digest, materialize, replay
from review_h3_ewc_clocks import processed_before

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


class PariRecoveryTests(unittest.TestCase):
    def test_projection_by_slot_without_outcomes(self):
        slots = [*range(5), *range(128, 133)]
        players = [dict(player_slot=slot, account_id=i+1, hero_id=i+11, kills=5)
                   for i, slot in enumerate(slots)]
        game = dict(series_id=33, series_type=1, leagueid=20395, match_id=10, game_mode=2,
                    radiant_team_id=99, dire_team_id=1, players=players[::-1], radiant_win=True)
        record = dict(match=dict(startedAtUs='1000000', receiptSha256='a'*64),
                      serverBuild='6969', replaySha256='b'*64)
        row = dict(series='33', seriesType=1, teams=[1, 99])
        target = project(game, row, '10', record)
        self.assertEqual(target['players'], [[str(i+1), i+11] for i in range(10)])
        self.assertEqual(target['teams'], ['99', '1'])
        self.assertEqual(target, project(dict(game, radiant_win=False), row, '10', record))
        for bad in [dict(player_slot=129), dict(account_id=2), dict(hero_id=12), dict(account_id=None)]:
            with self.assertRaises(ValueError):
                project(dict(game, players=[dict(players[0], **bad), *players[1:]]), row, '10', record)

    def test_supplement_verifies_cutoffs_and_is_not_a_release(self):
        table = materialize(EVIDENCE)
        self.assertEqual(digest(table), 'e08f0075b457765fe935e87e5f308997f8e222710eda9e75b13c02c0bbe1f058')
        self.assertEqual(table['common'], dict(maps=52, wholeSeries=23))
        self.assertEqual((table['missingMaps'], table['missingSeries']), (0, 2))
        self.assertFalse(any(table[k] for k in ('trainingPerformed', 'independentTestPerformed',
                                                'deployable', 'strictEligibleMaps')))
        report = json.loads((EVIDENCE / 's3-04-h3-pari-h2-recovery.json').read_bytes())
        self.assertEqual(len(set(report['controlMaps'])), 9)
        rows = {r['matchId']: r for r in table['rows']}
        for sid, group in report['additions'].items():
            matches = [rows[m['matchId']] for m in group['maps']]
            donors = table['additions'][sid]['donors']
            self.assertTrue(set(donors).isdisjoint(r['matchId'] for r in matches))
            self.assertEqual({k for r in matches for k in r['historyIds']}, set(donors))
            cutoff = int(matches[0]['featureHistoryCutoffAtUs'])
            for row in matches:
                self.assertEqual(int(row['featureHistoryCutoffAtUs']), cutoff)
                self.assertEqual(len(row['inputs']), 14)
            for donor in donors.values():
                self.assertNotEqual(donor['seriesId'], sid)
                self.assertTrue(processed_before(donor, cutoff))

    def test_drift_or_partial_series_rejected(self):
        prior = json.loads((EVIDENCE / 's3-04-h3-pari-late-extension.json').read_bytes())
        recovery = json.loads((EVIDENCE / 's3-04-h3-pari-h2-recovery.json').read_bytes())
        combined = materialize(EVIDENCE)
        for mid in [prior['rows'][0]['matchId'], '9068183471']:
            changed = deepcopy(combined)
            next(r for r in changed['rows'] if r['matchId'] == mid)['inputs'][0] += 1
            with self.assertRaises(ValueError):
                delta(prior, changed, recovery)
        combined['rows'].pop()
        with self.assertRaises(ValueError):
            delta(prior, combined, recovery)
        with self.assertRaisesRegex(ValueError, 'Unrecognized reconstruction'):
            replay(EVIDENCE, b'{}')
