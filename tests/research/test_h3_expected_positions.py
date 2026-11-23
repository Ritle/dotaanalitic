import sys
import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from review_h3_expected_positions import Prior, agreement, freeze, reference, score, suggest


class ExpectedPositions(unittest.TestCase):
    def setUp(self):
        self.cutoff = datetime(2026, 6, 1, tzinfo=timezone.utc)
        self.day = timedelta(days=1)
        self.prior = Prior('1', 'outside', self.cutoff - 2*self.day, self.cutoff - self.day,
                           self.cutoff - self.day, 4)

    def test_boundaries_and_same_series(self):
        h = [replace(self.prior, start=self.cutoff-90*self.day),
             replace(self.prior, match_id='2', start=self.cutoff-91*self.day),
             replace(self.prior, match_id='3', end=self.cutoff),
             replace(self.prior, match_id='4', series='mine'),
             replace(self.prior, match_id='5', fetched=self.cutoff)]
        self.assertEqual(suggest(h, 'mine', self.cutoff, False), {'role': 4, 'observations': 2})
        self.assertEqual(suggest(h, 'mine', self.cutoff, True), {'role': 4, 'observations': 1})

    def test_cap_before_missing_labels_and_no_majority(self):
        h = [replace(self.prior, match_id=str(n), role=None) for n in range(2,22)] + [self.prior]
        self.assertEqual(suggest(h,'mine',self.cutoff,False), {'role': None, 'observations': 0})
        tied = [self.prior, replace(self.prior, match_id='2',role=5)]
        self.assertIsNone(suggest(tied,'mine',self.cutoff,False)['role'])
        plurality = tied + [replace(self.prior, match_id='3',role=3), replace(self.prior, match_id='4')]
        self.assertIsNone(suggest(plurality,'mine',self.cutoff,False)['role'])

    def test_target_fields_hidden_until_after_completion(self):
        def source(day):
            return {'startedAt': f'2026-04-0{day}T00:00:00Z','fetchedAt': f'2026-04-0{day}T01:00:00Z',
                    'members': [{'playerId': str(i+1), 'estimated': i%5+1} for i in range(10)]}
        maps = {str(i):source(i) for i in (1,2,3)}
        meta = {mid:{'completedAt':row['fetchedAt'], 'sourceSeriesId':mid} for mid,row in maps.items()}
        ledger = freeze(maps,meta)
        rows = ledger['predictions']
        self.assertTrue(all(x['role'] is None for x in rows['1']['retrospective']))
        maps['2']['members'][0].update(estimated=2, heroId=99, gpm=0, laneRole=3)
        self.assertEqual(reference(maps['2']['members']),[None]*10)
        changed = freeze(maps,meta)['predictions']
        self.assertEqual(rows['2'],changed['2'])
        self.assertEqual(rows['3']['retrospective'][0]['observations'],2)
        self.assertEqual(changed['3']['retrospective'][0]['observations'],1)

    def test_duplicate_suggested_positions_do_not_make_a_full_lineup(self):
        members = [{'estimated': i%5+1} for i in range(10)]
        guesses = [{'role': p['estimated'],'observations':4} for p in members]
        guesses[0] = {'role':2,'observations':1}
        r = score(['9'],'retrospective',{'predictions':{'9':{'retrospective':guesses}}},
                  {'9':{'members':members}},{'s':{'9','10'}})
        self.assertEqual(r['individual'],agreement(9,10))
        self.assertEqual(r['mapCoverage']['tenSuggested']['wholeObservedSeries'],0)
        self.assertEqual(r['mapCoverage']['twoValidFives']['maps'],0)
        self.assertIsNone(agreement(0,0)['agreement'])


if __name__ == '__main__':
    unittest.main()
