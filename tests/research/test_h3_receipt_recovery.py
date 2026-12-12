import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_receipt_recovery import describe_batches, recovery_rows


class ReceiptRecoveryTest(unittest.TestCase):
    def test_one_missing_receipt_covers_target_and_history_dependencies(self):
        events = [dict(window='validation', providerLeagueId='19696', name='fixture', batches=[
            dict(buildHypothesis='6789', headerIds=['1', '2'], clockIds=['1'], batch=[
                dict(series='series-a', pending=['1'], historyToVerify={}),
                dict(series='series-b', pending=['2'], historyToVerify={'2': '1'}),
            ]),
        ])]
        maps = {mid: dict(matchId=mid, receiptSha256=mid * 64, seriesId=mid) for mid in ['1', '2']}
        indexes = [{'2': dict(sourceSha256='2' * 64, url='http://replay123.valve.net/570/2_5.dem.bz2')}]
        with TemporaryDirectory() as root:
            rows = recovery_rows(events, maps, indexes, Path(root))
        shared, indexed = rows
        self.assertEqual((shared['matchId'], shared['status'], shared['seriesCount']), ('1', 'missing_receipt', 2))
        self.assertTrue(shared['uses'][0]['target'])
        self.assertEqual(shared['uses'][1]['historyFor'], ['2'])
        self.assertEqual(indexed['status'], 'verified_locator_index')
        self.assertEqual(describe_batches(events, rows)[0]['missingHeaderReceipts'], ['1'])
