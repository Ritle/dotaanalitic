import base64
import gzip
from hashlib import sha256
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_series_requests import expected_build
from review_h3_birmingham_6726 import RAW, client_index


class Birmingham6726Test(unittest.TestCase):
    def test_reuse_requires_exact_index_and_matching_client_and_server(self):
        def entry(name, data):
            return dict(url=RAW+name, sha256=sha256(data).hexdigest(),
                        gzipBase64=base64.b64encode(gzip.compress(data)).decode())
        index = entry('pak01_dir.txt', b'example')
        prior = {'sha256':index['sha256']}
        files = {'pak01_dir.txt':index,
                 'steam.inf':entry('steam.inf', b'appID=570\nClientVersion=6726\nServerVersion=6726\n')}
        self.assertEqual(client_index(files, prior), prior['sha256'])
        with self.assertRaisesRegex(ValueError, 'Package index differs'):
            client_index(files, {'sha256':'wrong'})
        files['steam.inf'] = entry('steam.inf', b'appID=570\nClientVersion=6726\nServerVersion=6725\n')
        with self.assertRaisesRegex(ValueError, 'client identity'):
            client_index(files, prior)

    def test_dates_limit_guesses_but_preserve_observed_headers(self):
        starts = {'anchor':11, 'early':9, 'first':10, 'end':20, 'verified':21}
        builds = {'anchor':'6726', 'verified':'6726'}
        def guess(mid):
            return expected_build(mid, starts, builds, ['anchor'], {}, {'6726':(10,20)})
        self.assertEqual([guess(i) for i in ('early','first','end','verified')], [None,'6726',None,'6726'])
