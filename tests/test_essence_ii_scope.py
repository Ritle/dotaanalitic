import copy
import importlib.util
import unittest
from pathlib import Path

script = Path(__file__).resolve().parents[1] / 'tools/research/essence-ii-scope.py'
spec = importlib.util.spec_from_file_location('essence_scope', script)
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class EssenceMembershipTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        slug, digest = scope.CAPTURES['20009']
        cls.source = scope.load(scope.EVIDENCE + 's3-09-' + slug + '-membership.json.gz', digest)

    def test_one_complete_series_per_node_and_fixture(self):
        rows, orphans = scope.meetings(self.source)
        self.assertEqual((len(rows), orphans), (9, []))
        self.assertEqual(sum(r['disclosedClub'] for r in rows), 3)
        self.assertTrue(all(r['stage'] == 'Playoffs' for r in rows))

    def test_missing_sibling_map_and_duplicate_fixture_fail(self):
        source = copy.deepcopy(self.source)
        source['valve']['data']['nodes'][0]['maps'].pop()
        with self.assertRaises(AssertionError):
            scope.meetings(source)
        source = copy.deepcopy(self.source)
        fixture = next(f for f in source['fixtures']['data'] if f['bestOf'] == 3)
        source['fixtures']['data'].append(fixture)
        with self.assertRaises(AssertionError):
            scope.meetings(source)

    def test_slam_v_orphan_is_outside_played_bracket(self):
        slug, digest = scope.CAPTURES['17420']
        source = scope.load(scope.EVIDENCE + 's3-09-' + slug + '-membership.json.gz', digest)
        rows, orphan = scope.meetings(source)
        self.assertEqual((len(rows), orphan), (10, ['1044029']))
