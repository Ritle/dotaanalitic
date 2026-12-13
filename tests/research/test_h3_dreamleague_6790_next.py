from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_6790_next import validate_reused_history


class DreamLeagueReusedHistoryTest(unittest.TestCase):
    def test_requires_planned_sources_in_verified_history_for_matching_build(self):
        key = '["opendota","1098540"]'
        batch = dict(batch=[dict(series=key, verifiedHistory={'1': ['8', '9']})])
        draft = dict(matchId='1', build='6790', context=dict(historyIds=['7', '8', '9']))
        result = dict(targetSeries=[dict(seriesKey=key, drafts=[draft])])
        validate_reused_history(batch, result)

        draft['context']['historyIds'] = ['8']
        with self.assertRaisesRegex(ValueError, 'lacks timely evidence'):
            validate_reused_history(batch, result)

        draft['build'] = '6791'
        validate_reused_history(batch, result)
