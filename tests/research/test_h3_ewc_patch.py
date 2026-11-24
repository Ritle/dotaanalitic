import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_patch import matching_notes_version, patch_keys


class EwcPatchTests(unittest.TestCase):
    def test_version_order_uses_numbered_keys_only(self):
        data = b'  "DOTA_Patch_7_9e_A" "7.42"\n"DOTA_PATCH_7_10_B" "x"\n"DOTA_Patch_7_10a_C" "x"'
        notes = dict(sha256='same', counts=patch_keys(data))
        self.assertEqual(notes['counts'], {'7.09e': 1, '7.10': 1, '7.10a': 1})
        self.assertEqual(matching_notes_version(notes, notes), '7.10a')

    def test_equal_latest_key_is_insufficient_for_matching_archives(self):
        reference = dict(sha256='original', counts={'7.41d': 1})
        with self.assertRaises(ValueError):
            matching_notes_version(reference, dict(reference, sha256='different'))
        empty = dict(sha256='same', counts={})
        with self.assertRaises(ValueError):
            matching_notes_version(empty, empty)
