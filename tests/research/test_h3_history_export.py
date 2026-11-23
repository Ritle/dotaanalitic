import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from export_h3_pair_history import SLOTS, players


class HistoryDraftTest(unittest.TestCase):
    def test_native_slots_and_missing_kills(self):
        rows = [{'s': s, 'h': i + 1} for i, s in enumerate(SLOTS)]
        ordered = players(rows[::-1], 's', 'h')
        self.assertEqual([r['slot'] for r in ordered], SLOTS)
        self.assertTrue(all(r['kills'] is None for r in ordered))
        for broken in (rows[:-1], rows[:-1] + [rows[0]], rows[:-1] + [{'s': 132, 'h': 1}]):
            with self.assertRaises(ValueError):
                players(broken, 's', 'h')


@unittest.skipIf(sys.version_info < (3, 14), 'Zstandard replay inspection uses Python 3.14+')
class ReplayHeaderTest(unittest.TestCase):
    def test_namespaces_and_truncated_input(self):
        from review_h3_replay_header import header
        stamp = b'PBDEMS2\0'
        directory = b'/dota_v123/dota'
        fields = b'\x0a\x08' + stamp + b'\x10\x30\x32' + bytes([len(directory)]) + directory + b'\x68\x07'
        container = stamp + b'\0' * 8 + b'\x01\x00' + bytes([len(fields)]) + fields
        result = header(container)
        self.assertEqual((result['patchVersionField'], result['buildNumField'], result['directoryVersion']),
                         (48, 7, '123'))
        for damaged in (container[:-1], b'invalid', stamp + b'\0' * 8 + b'\x81' * 11):
            with self.assertRaises(ValueError):
                header(damaged)


if __name__ == '__main__':
    unittest.main()
