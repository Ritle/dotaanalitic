from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia_recovery import NAME, client_profiles, combine, digest, materialize, micros, previous

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


class WallachiaRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.parent = previous(EVIDENCE)
        self.delta = json.loads((EVIDENCE / NAME).read_bytes())

    def test_verified_extension_preserves_every_parent_row(self):
        table = materialize(EVIDENCE)
        self.assertEqual(table['common'], dict(maps=57, wholeSeries=25))
        self.assertEqual([r for r in table['rows'] if r not in self.delta['rows']], self.parent['rows'])
        self.assertEqual(len(table['sources']['heroBlobs']), 38)
        self.assertEqual(len(table['controlMaps']), 3)
        self.assertEqual([r['teamASide'] for r in self.delta['rows']], ['radiant', 'dire', 'dire', 'radiant', 'dire'])
        self.assertTrue(all('9007784381' in r['historyIds'] and '9010014985' not in r['historyIds']
                            for r in self.delta['rows']))
        for key in ('accountId', 'playerId', 'radiantWin', 'teamAWon'):
            self.assertNotIn(key, json.dumps(table))

    def test_late_or_sibling_history_rejected(self):
        cutoff = micros(self.delta['rows'][0]['startedAt'])
        for change in [dict(seriesId='1145377'), dict(completedAtUs=str(cutoff)),
                       dict(statsDateTime=cutoff // 10**6), dict(parsedDateTime=cutoff // 10**6)]:
            extra = deepcopy(self.delta)
            extra['additions']['1145377']['donors']['9007784381'].update(change)
            with self.assertRaisesRegex(ValueError, 'Late or sibling'):
                combine(self.parent, extra)

    def test_refuse_changed_base_scope_or_partial_series(self):
        for key in ['deployable', 'trainingPerformed', 'independentTestPerformed', 'strictEligibleMaps']:
            with self.assertRaises(ValueError):
                combine(self.parent, dict(self.delta, **{key: True}))
        rows = self.delta['rows']
        for bad in [rows[:-1], [rows[1], *rows[1:]]]:
            with self.assertRaises(ValueError):
                combine(self.parent, dict(self.delta, rows=bad))
        self.parent['rows'][0]['inputs'][0] = 1234
        with self.assertRaises(ValueError):
            combine(self.parent, self.delta)

    def test_rehashed_target_cannot_change_cutoff_or_side(self):
        for change in [dict(teamASide='radiant'), dict(featureHistoryCutoffAtUs='1')]:
            extra = deepcopy(self.delta)
            extra['rows'][1].update(change)
            extra['combinedRowsSha256'] = digest(sorted(self.parent['rows'] + extra['rows'],
                                                        key=lambda r: (r['startedAt'], r['matchId'])))
            with self.assertRaisesRegex(ValueError, 'Target binding'):
                combine(self.parent, extra)

    def test_profile_requires_exact_build_blob(self):
        entry = dict(type='file', path='dota/scripts/npc/heroes/test.txt', sha='one')
        cards = {'3': dict(id=3, name='test')}
        value = dict(heroId=3, name='test', blob='one')
        self.assertEqual(client_profiles([entry], cards, [value], {3}), {3: value})
        for bad in [dict(blob='two'), dict(heroId=4), dict(name='other')]:
            with self.assertRaises(ValueError):
                client_profiles([entry], cards, [{**value, **bad}], {3})
