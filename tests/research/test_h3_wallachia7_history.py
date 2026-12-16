import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia7_history import common_history, inspect_history, verified_series
from plan_h3_wallachia7_history import joint_request


def draft(*ids):
    return dict(complete=False, candidateSupplementsAfterArchiveCommit=[
        dict(matchId=mid, payloadSha256='hash-' + mid) for mid in ids
    ])


class SharedHistoryTest(unittest.TestCase):
    def setUp(self):
        self.maps = {mid: dict(receiptSha256='hash-' + mid, startedAtUs=at)
                     for mid, at in [('1', '12'), ('2', '9'), ('3', '8')]}

    def test_selects_earliest_shared_candidate_only_for_pending_maps(self):
        targets = [draft('3', '2', '1'), dict(complete=True), draft('1', '2')]
        self.assertEqual(common_history(targets, self.maps), ['2', '1'])
        self.assertEqual(common_history([draft('3'), draft('1')], self.maps), [])

    def test_duplicate_or_changed_receipt_cannot_silently_change_selection(self):
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            common_history([draft('1', '1'), draft('1')], self.maps)
        self.maps['2']['receiptSha256'] = 'changed'
        with self.assertRaisesRegex(ValueError, 'changed'):
            common_history([draft('1', '2'), draft('1', '2')], self.maps)

    def test_checks_both_clocks_per_map_and_excludes_same_series(self):
        source = dict(matchId='2', seriesId='4', isPro=True, startedAtUs='1000000', completedAtUs='2000000')
        early = dict(seriesId='5', startedAtUs='4000000')
        later = dict(early, startedAtUs='5000000')
        for parsed, stats in ((3, 4), (4, 3), (3, None), (None, 3)):
            clocks = {'2': dict(parsedDateTime=parsed, statsDateTime=stats)}
            self.assertEqual(inspect_history(early, [source], clocks)[0], [])
            expected = [] if None in (parsed, stats) else [source]
            self.assertEqual(inspect_history(later, [source], clocks)[0], expected)
            self.assertEqual(inspect_history(dict(later, seriesId='4'), [source], clocks)[0], [])

    def test_missing_valve_node_blocks_series(self):
        with self.assertRaisesRegex(ValueError, 'Unverified BO3'):
            verified_series({'node_groups': []}, {'1': dict(seriesId='3')}, '3')

    def test_request_minimizes_shared_map_count_before_completion_time(self):
        def covers(history, target):
            return {'covered': any(target in row['helps'] for row in history)}

        one = dict(matchId='1', helps='a', completedAtUs='10')
        two = dict(matchId='2', helps='b', completedAtUs='11')
        shared = dict(matchId='3', helps='ab', completedAtUs='30')
        first = dict(matchId='4', helps='ab', completedAtUs='15')
        with patch('plan_h3_wallachia7_history.coverage', side_effect=covers):
            self.assertEqual(joint_request('ab', [], [shared, one, first, two]), (2, ['4']))
            self.assertEqual(joint_request('ab', [one], [two, shared]), (2, ['2']))
            self.assertEqual(joint_request('ab', [first], []), (1, []))
            self.assertEqual(joint_request('ab', [], [one]), (0, None))
            with self.assertRaisesRegex(ValueError, 'Duplicate'):
                joint_request('ab', [], [one, one])

    def test_explicit_limit_can_find_four_required_sources(self):
        def covers(history, target):
            return {'covered': any(row['matchId'] == target for row in history)}

        candidates = [dict(matchId=str(i), completedAtUs=str(i)) for i in range(1, 5)]
        targets = ['1', '2', '3', '4']
        with patch('plan_h3_wallachia7_history.coverage', side_effect=covers):
            self.assertEqual(joint_request(targets, [], candidates), (0, None))
            self.assertEqual(joint_request(targets, [], candidates, max_sources=4), (1, targets))
