import hashlib
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from review_h3_stratz_patches import eligible, validate_match


class ProviderPatches(unittest.TestCase):
    def setUp(self):
        slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
        self.archive = dict(isPro=True, matchId='123', seriesId='10', startedAtUs='1000000',
                            completedAtUs='5000000', players=[dict(slot=s, heroId=s+1) for s in slots])
        self.match = dict(id=123, seriesId=10, leagueId=11, startDateTime=1, durationSeconds=4, gameVersionId=188,
                          players=[dict(playerSlot=s, heroId=s+1, isRadiant=s < 128) for s in reversed(slots)])

    def validate(self):
        body = json.dumps({'data': {'match': self.match}})
        receipt = dict(status=200, id='123', fetchedAt='2026-11-01T03:00:00Z',
                       body=body, bodySha256=hashlib.sha256(body.encode()).hexdigest())
        return validate_match(receipt, self.archive, '11', {188: '7.41d'})

    def test_label_survives_slot_reordering_without_inventing_known_at(self):
        row = self.validate()
        self.assertEqual(row['patchName'], '7.41d')
        self.assertIsNone(row['knownAt'])

    def test_conflicting_side_or_version_fails_closed(self):
        self.match['players'][0]['isRadiant'] = True
        with self.assertRaisesRegex(ValueError, 'Draft differs'):
            self.validate()
        self.match['players'][0]['isRadiant'] = False
        self.match['gameVersionId'] = 999
        with self.assertRaisesRegex(ValueError, 'Unknown provider version'):
            self.validate()

    def test_only_earlier_other_series_on_same_version_counts(self):
        target = self.archive | dict(matchId='T', startedAtUs='100')
        prior = self.archive | dict(matchId='H', seriesId='9', startedAtUs='2', completedAtUs='99')
        versions = {mid: {'versionId': 188} for mid in ('T', 'H')}
        self.assertTrue(eligible(target, prior, versions))
        self.assertFalse(eligible(target, prior | {'completedAtUs': '100'}, versions))
        self.assertFalse(eligible(target, prior | {'seriesId': '10'}, versions))
        self.assertFalse(eligible(target, prior, versions | {'H': {'versionId': 187}}))
