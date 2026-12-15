import sys
import unittest
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'tools'/'research'))
from audit_h3_expansion import counts, differences, inspect_history, merge_verified_profiles


class ExpansionTest(unittest.TestCase):
    def test_merge_accepts_equal_profile_and_preserves_conflict_gate(self):
        baseline = {'6725': {1: {'move_speed': 300, 'attack_range': 175}}}
        duplicates = {'6725': {1: {'move_speed': 300, 'attack_range': 175}}}
        new_profile = {1: {'move_speed': 295, 'attack_range': 175}}
        merged = merge_verified_profiles(baseline, {**duplicates, '6726': new_profile})
        self.assertIs(merged['6725'], baseline['6725'])
        self.assertEqual(merged['6726'], new_profile)
        self.assertNotIn('6726', baseline)
        with self.assertRaisesRegex(ValueError, 'Conflicting client profile evidence'):
            merge_verified_profiles(baseline, {'6725': new_profile})

    def test_history_only_member_prevents_complete_series(self):
        rows = [dict(id='3',series='one')]
        members = {'one':{'3','4'}}
        self.assertEqual(counts(rows,members),dict(maps=1,wholeSeries=0,mapsInWholeSeries=0))
        self.assertEqual(counts(rows+[dict(id='4',series='one')],members)['wholeSeries'],1)
        with self.assertRaises(ValueError):
            counts(rows,{})

    def test_client_missing_stat_stays_unknown_and_swapping_sides_flips_sign(self):
        sides = [list(range(5)),list(range(5,10))]
        client = {h:dict(move_speed=300+h,attack_range=200+2*h) for h in range(10)}
        self.assertEqual(differences(client,sides),[-5,-10])
        self.assertEqual(differences(client,sides[::-1]),[5,10])
        del client[0]['attack_range']
        self.assertIsNone(differences(client,sides))
        self.assertIsNone(differences({},sides))
        for invalid in (True, float('nan'), float('inf'), -1):
            client[0]['attack_range'] = invalid
            self.assertIsNone(differences(client, sides))

    def test_unknown_clocks_only_enter_upper_bound(self):
        def m(mid,series,end):
            return dict(matchId=mid,seriesId=series,isPro=True,startedAtUs='1000000',completedAtUs=str(end*10**6))
        t=dict(startedAtUs='100000000',seriesId='target')
        maps=[m('1','other',70),m('2','other',71),m('3','target',72),m('4','other',100),m('5','other',80)]
        clocks={'1':dict(parsedDateTime=98,statsDateTime=99),'5':dict(parsedDateTime=None,statsDateTime=100)}
        confirmed,potential=inspect_history(t,maps,clocks)
        self.assertEqual([r['matchId'] for r in confirmed],['1'])
        self.assertEqual([r['matchId'] for r in potential],['1','2'])
