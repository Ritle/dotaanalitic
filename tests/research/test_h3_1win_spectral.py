from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_1win_spectral as review


def source():
    return dict(id=11, seriesId=91, leagueId=99, startDateTime=100, durationSeconds=50,
                parsedDateTime=160, statsDateTime=170, gameVersionId=189,
                lobbyType='PRACTICE', gameMode='CAPTAINS_MODE',
                players=[dict(playerSlot=k, heroId=h) for k,h in zip(review.SLOTS, range(1,11), strict=True)])


def at(second):
    return datetime.fromtimestamp(second, timezone.utc).isoformat()


class SpectralReviewTests(unittest.TestCase):
    def setUp(self):
        self.lead = ('99','91','1970-01-01','1970-01-01')
        self.target = dict(matchId='21', seriesId='92', startedAtUs='300000000', players=[
            dict(slot=k,heroId=h) for k,h in zip(review.SLOTS,[1,2,6,11,12,7,13,14,15,16],strict=True)])

    def parse(self, **changes):
        return review.project('11',{**source(),**changes}, self.lead, at(600))

    def test_exact_binding_and_nullable_pro_status(self):
        draft = self.parse(players=list(reversed(source()['players'])))
        self.assertIsNone(draft['isPro'])
        self.assertIsNone(draft['serverBuild'])
        self.assertEqual(draft['completedAtUs'],'150000000')
        self.assertEqual([p['slot'] for p in draft['players']],review.SLOTS)
        for change in (dict(id=12),dict(seriesId=1),dict(leagueId=1),dict(gameMode='ALL_PICK'),
                       dict(lobbyType='RANKED'),dict(durationSeconds=-1),dict(parsedDateTime=100),
                       dict(statsDateTime=601),dict(statsDateTime=None),dict(didRadiantWin=True)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.parse(**change)
        with self.assertRaises(ValueError):
            review.project('11',source(),('99','91','1970-01-02','1970-01-02'),at(600))

    def test_missing_slots_duplicate_heroes_and_private_fields_rejected(self):
        for change in (dict(playerSlot=1),dict(heroId=2),dict(heroId=True),dict(steamAccountId=1)):
            players = source()['players']
            players[0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.parse(players=players)
        with self.assertRaises(ValueError):
            self.parse(players=source()['players'][:-1])

    def test_ally_pair_is_unordered_and_never_formed_across_sides(self):
        draft = self.parse()
        self.assertEqual(review.shared_pairs(draft,self.target,'radiantAlly'),[[1,2]])
        self.assertEqual(review.shared_pairs(draft,self.target,'direAlly'),[])
        swapped = dict(draft,players=[dict(p,slot=p['slot']^128) for p in draft['players']])
        self.assertEqual(review.shared_pairs(swapped,self.target,'radiantAlly'),[[1,2]])

    def test_first_start_controls_both_clocks_and_strict_window(self):
        def scan(**change):
            return review.scan({'11':self.parse(**change)}, self.target,'radiantAlly',100000000,200000000)
        self.assertEqual(scan()['timely'],{'11':[[1,2]]})
        for key in ('parsedDateTime','statsDateTime'):
            self.assertEqual(scan(**{key:200})['late'],['11'])
        self.assertEqual(scan(startDateTime=99)['timely'],{})
        self.assertEqual(scan(durationSeconds=100,parsedDateTime=210,statsDateTime=211)['late'],[])
        self.target['seriesId'] = '91'
        self.assertEqual(scan()['timely'],{})

    def test_protected_series_includes_previously_seen_siblings(self):
        groups = {'91':['11','12']}
        for split in (({'12'},set()),(set(),{'opendota:91'})):
            with self.subTest(split=split), self.assertRaises(ValueError):
                review.check_groups(groups,{}, {'reserved':split})
        with self.assertRaises(ValueError):
            review.check_groups(groups,{'13':dict(series='91')}, {'holdout':({'13'},set())})

    def test_pinned_summary_keeps_only_search_evidence(self):
        packet = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-spectral.json',review.REPORT_SHA)
        self.assertEqual(packet['mapsByLeague'],{'19937':19,'20026':19})
        self.assertEqual(len(packet['series']),8)
        self.assertEqual(len(packet['candidates']),5)
        self.assertEqual(packet['series']['1127050']['blockingPairs'][0]['timely'],{'8921925549':[[26,60]]})
        self.assertEqual(packet['series']['1127604']['blockingPairs'][0]['late'],['8928156697'])
        self.assertEqual(packet['series']['1127423']['blockingPairs'][0]['timely'],{})
        self.assertEqual(packet['verifiedCommon'],dict(maps=46,wholeSeries=23))
        for candidate in packet['candidates'].values():
            self.assertIsNone(candidate['isPro'])
            self.assertIsNone(candidate['serverBuild'])
        for key in ('targetOutcomesIncluded','trainingPerformed','scoringPerformed','independentEvaluation',
                    'queueChanged','calibrationMapsAdded','deployable'):
            self.assertFalse(packet[key])
        self.assertNotRegex(json.dumps(packet).lower(),
                            'token|password|steamid|accountid|playerid|radiantwin|teamawon|probability|https?://')
