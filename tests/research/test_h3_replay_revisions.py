import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import review_h3_replay_revisions as audit
from review_h3_replay_revisions import build_index, inspect, representatives


class ReplayRevisionTests(unittest.TestCase):
    def test_first_by_time_then_numeric_match_id(self):
        maps = [{'clientRevision': rev, 'matchId': mid, 'startedAt': date} for rev, mid, date in
                [('a', '1', '2026-09-26'), ('a', '11', '2026-09-25'), ('a', '2', '2026-09-25'),
                 ('b', '3', '2026-09-27')]]
        self.assertEqual({k: m['matchId'] for k, m in representatives(maps).items()}, {'a': '2', 'b': '3'})

    def test_archive_requires_matching_server_and_unique_build(self):
        valid = {'steamInf': 'appID=570\nClientVersion=6934\nServerVersion=6934',
                 'revision': 'a' * 40, 'message': '6934 | https://steamdb.info/patchnotes/25401230/'}
        self.assertEqual(build_index([valid])['6934']['steamBuildId'], 25401230)
        for files in ([valid, valid], [dict(valid, steamInf=valid['steamInf'].replace('ServerVersion=6934',
                                                                        'ServerVersion=6933'))],
                      [dict(valid, message=valid['message'] + ' https://steamdb.info/patchnotes/25329722/')]):
            with self.assertRaises(ValueError):
                build_index(files)

    def test_rejects_replay_for_different_map_before_decode(self):
        with self.assertRaisesRegex(ValueError, 'discovery mismatch'):
            inspect({'matchId': '123', 'source': 'http://replay123.valve.net/570/124_11.dem.bz2'}, 'a' * 64)

    def test_only_observed_release_build_counts_and_partial_series_stays_partial(self):
        maps = [{'matchId': mid, 'seriesId': '1', 'clientRevision': rev, 'startedAt': '2026-09-' + day}
                for mid, rev, day in [('10', 'a', '19'), ('11', 'b', '20'), ('12', 'b', '21')]]
        revisions = [{'revision': rev, 'name': 'Client 6933', 'maps': size} for rev, size in [('a', 1), ('b', 2)]]
        sources = {'samples': [{'matchId': '11', 'sha256': 'two'}], 'clientFiles': [], 'steamPostUrl': 'test',
                   'event': {'appid': 570, 'event_name': '7.41f Gameplay Patch', 'build_id': 123}}
        inputs = {audit.SOURCES: sources, audit.PILOT: {'maps': maps, 'revisions': revisions},
                  audit.FIRST_REPORT: {'discoveryReceipts': {'10': 'x', '11': 'y'}},
                  audit.BUNDLE: {'matchId': '10', 'sha256': 'one'}}
        with (patch.object(audit, 'read_pinned', side_effect=lambda path, _: inputs[path]),
              patch.object(audit, 'build_index', return_value={'6933': {'steamBuildId': 123}}),
              patch.object(audit, 'inspect', side_effect=[{'directoryVersion': '6933'}, {'directoryVersion': '6934'}])):
            report = audit.review()
        self.assertEqual([r['canonicalBalancePatch'] for r in report['samples']], ['7.41f', None])
        self.assertEqual(report['coverage']['matchingDirectories'], 1)
        self.assertEqual(report['coverage']['patchConfirmedMaps'], 1)
        self.assertEqual(report['coverage']['fullyInspectedSeries'], 0)
        self.assertEqual(report['coverage']['patchConfirmedWholeSeries'], 0)


if __name__ == '__main__':
    unittest.main()
