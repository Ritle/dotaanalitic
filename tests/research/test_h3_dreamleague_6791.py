import sys
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_6791 import verify_client


class DreamLeagueClientTest(unittest.TestCase):
    def test_profile_requires_matching_build_and_package_entry(self):
        manifest = b'appID=570\nClientVersion=6791\nServerVersion=6791\n'
        data = b'fixture'
        entry = f'scripts/npc/npc_heroes.txt CRC:{zlib.crc32(data):08x} size:{len(data)}\n'.encode()
        self.assertEqual(verify_client(manifest, entry, data)['size'], len(data))
        with self.assertRaisesRegex(ValueError, 'Wrong client or server build'):
            verify_client(manifest.replace(b'ServerVersion=6791', b'ServerVersion=6790'), entry, data)
        with self.assertRaisesRegex(ValueError, 'differs from index'):
            verify_client(manifest, entry, b'fIxture')
        with self.assertRaisesRegex(ValueError, 'Expected one hero resource'):
            verify_client(manifest, entry * 2, data)
        self.assertEqual(verify_client(manifest.replace(b'6791', b'6856'), entry, data, build='6856')['size'],
                         len(data))
