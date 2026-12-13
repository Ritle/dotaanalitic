from hashlib import sha1
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia7_6723 import REVISION, verify_tree_files


class ArchivedTreeTest(unittest.TestCase):
    def test_requires_matching_path_size_and_git_blob(self):
        data = b'version'
        path = 'dota/steam.inf'
        digest = sha1(b'blob 7\0' + data).hexdigest()
        entry = dict(path=path, size=7, type='blob', sha=digest)
        tree = dict(sha=REVISION, truncated=False, tree=[entry])
        self.assertEqual(verify_tree_files(tree, {path: data}), {path: digest})

        with self.assertRaisesRegex(ValueError, 'differs from Git tree'):
            verify_tree_files(tree, {path: b'versioN'})
        with self.assertRaisesRegex(ValueError, 'Expected one archived file'):
            verify_tree_files(dict(tree, tree=[entry, entry]), {path: data})
        with self.assertRaisesRegex(ValueError, 'Invalid 6723 tree'):
            verify_tree_files(dict(tree, truncated=True), {path: data})
