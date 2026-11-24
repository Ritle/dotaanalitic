import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from audit_h3_birmingham_series import fetch_prefix, review_series

PLAN = dict(seriesKey='["opendota","2"]',earlierMatchId='1',targetMatchIds=['2','3'])
PLAYERS = [dict(slot=slot,heroId=i+1) for i,slot in enumerate([0,1,2,3,4,128,129,130,131,132])]
MAPS = {str(i):dict(seriesId='1' if i==1 else '2',players=PLAYERS,
                    startedAtUs=str(i*10),completedAtUs=str(i*10+1)) for i in (1,2,3)}


class SeriesCoverageTests(unittest.TestCase):
    def test_all_targets_must_match_witness_build(self):
        report = review_series(PLAN,MAPS,{'1':'100','2':'100','3':'101'})
        self.assertFalse(report['wholeSeriesCovered'])
        self.assertEqual([t['status'] for t in report['targets']],['covered','different_build'])
        self.assertEqual(report['targets'][0]['pairs']['opposing'],25)
        self.assertIsNone(report['targets'][1]['pairs'])

    def test_missing_replay_is_reported_on_each_affected_map(self):
        for builds, statuses in [({'1':None,'2':None,'3':'100'}, ['missing_replay','missing_replay']),
                                 ({'1':'100','2':'100','3':None}, ['covered','missing_replay'])]:
            result = review_series(PLAN,MAPS,builds)
            self.assertFalse(result['wholeSeriesCovered'])
            self.assertEqual([t['status'] for t in result['targets']],statuses)

    def test_complete_series_counts_each_target_once(self):
        result = review_series(PLAN,MAPS,dict.fromkeys(MAPS,'100'))
        self.assertTrue(result['wholeSeriesCovered'])
        self.assertEqual([t['matchId'] for t in result['targets']],['2','3'])

    def test_rate_limit_and_server_failure_cannot_be_recorded_as_missing_replays(self):
        url = 'http://replay271.valve.net/570/123_456.dem.bz2'
        for code in (404,410,429,503):
            error = HTTPError(url,code,'fixture',{},None)
            with self.subTest(code=code), patch('audit_h3_birmingham_series.urlopen',side_effect=error):
                if code in (404,410):
                    self.assertEqual(fetch_prefix(url),{'status':code})
                else:
                    with self.assertRaises(HTTPError):
                        fetch_prefix(url)
