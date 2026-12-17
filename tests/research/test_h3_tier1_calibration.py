from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_tier1_calibration import (
    DONOR, MANIFEST, PARENT, TARGETS, anchored_side, classify, fingerprint, merge, read_pinned, series_key,
)
from review_h3_ewc_1118459 import IDS, REPORT_SHA, join

ROOT = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'
REPORT = ROOT / 's3-04-h3-tier1-calibration-extension.json'


class Tier1CalibrationTests(unittest.TestCase):
    def setUp(self):
        manifest = read_pinned(ROOT / MANIFEST[0].name, MANIFEST[1])
        self.base = read_pinned(ROOT / PARENT, manifest['receipts'][PARENT])
        self.result = read_pinned(REPORT, 'e0e7fb21f12291d159be3318f0c1f57fb21304c52bed1e8e90c463663089c20a')
        self.proof = self.result['targetSeries']
        self.donors = self.result['historyEvidence']
        self.extra = dict(orders=self.result['featureOrder'], rows=[
            r for r in self.result['rows'] if r['matchId'] in self.result['addedCalibrationMapIds']
        ])

    def test_calendar_bound_to_registry_query(self):
        manifest = json.loads((ROOT / MANIFEST[0].name).read_bytes())
        inventory = self.result['inventory']
        self.assertEqual(self.result['guard'], manifest['guard'])
        self.assertEqual(fingerprint({sid: dict(maps=r['maps']) for sid, r in inventory.items()}),
                         manifest['requestSha256'])
        self.assertEqual(len(inventory), 167)
        self.assertEqual(len(self.result['exposureSources']), 11)
        for lid, counts in self.result['counts'].items():
            self.assertEqual(counts, Counter(r['status'] for r in inventory.values() if r['league'] == lid))
        self.assertEqual(inventory['1118725']['status'], 'pc2_review')
        self.assertEqual({sid for sid, r in inventory.items() if r['status'] == 'ready_for_profiles'}, set(TARGETS))
        for sid in TARGETS:
            self.assertIn(sid, self.result['guard']['eligible'])
            self.assertTrue(inventory[sid]['exposureIndexes'])

    def test_pc2_pair_appends_to_36_and_does_not_change_older_rows(self):
        extension = read_pinned(ROOT / 's3-04-h3-ewc-1118459-calibration-extension.json', REPORT_SHA)
        added = [r for r in extension['rows'] if r['matchId'] in IDS]
        self.assertEqual(extension['inputs']['parent'], fingerprint(self.result))
        self.assertEqual(extension['removedSiblingMaps'], 1)
        self.assertEqual(extension['independentDisposition'], 'excluded_as_previously_exposed')
        self.assertFalse(extension['independentEvaluation'] or extension['deployable'])
        self.assertEqual([r['teamASide'] for r in added], ['dire', 'radiant'])
        self.assertEqual({r['featureHistoryCutoffAtUs'] for r in added}, {extension['commonCutoffAtUs']})
        self.assertTrue(all(not set(IDS).intersection(r['historyIds']) for r in added))
        table = dict(orders=extension['featureOrder'], rows=added)
        self.assertEqual(extension['rows'], join(self.result, table))
        self.assertEqual(extension['verifiedCommon'], dict(maps=38, wholeSeries=19))
        for bad in (added[:1], added[::-1], [dict(added[0], historyIds=IDS), added[1]]):
            with self.assertRaises(ValueError):
                join(self.result, dict(table, rows=bad))

    def test_keep_all_parent_rows_and_complete_pairs(self):
        rows = merge(self.base, self.extra, self.proof, self.donors)
        self.assertEqual(rows, self.result['rows'])
        self.assertEqual([r for r in rows if r not in self.extra['rows']], self.base['rows'])
        self.assertEqual([r['teamASide'] for r in self.extra['rows']], ['dire', 'radiant', 'dire', 'dire', 'dire', 'dire', 'dire', 'radiant'])
        self.assertEqual(len(rows), 36)
        self.assertEqual(self.result['remainingMaps'], 14)
        for key in ('targetOutcomesIncluded', 'strictEligibleMaps', 'trainingPerformed',
                    'independentEvaluation', 'frozenH2Changed', 'deployable'):
            self.assertFalse(self.result[key])
        for private in ('accountId', 'playerId', 'radiantWin', 'teamAWon'):
            self.assertNotIn(private, json.dumps(self.result))

    def test_earlier_calibration_source_is_not_a_new_target(self):
        self.assertEqual(sum(r['matchId'] == DONOR for r in self.result['rows']), 1)
        self.assertNotIn(DONOR, self.proof['1118203']['historyIds'])
        self.assertEqual(self.proof['1118406']['essentialHistoryIds'], [DONOR])
        self.assertIn('8885275216', self.proof['1118203']['essentialHistoryIds'])
        cutoff = int(self.proof['1118406']['startUs'])
        for change in (dict(completedAtUs=str(cutoff)), dict(statsDateTime=cutoff // 10**6),
                       dict(parsedDateTime=cutoff // 10**6), dict(statsDateTime=None),
                       dict(seriesId='1118406'), dict(serverBuild='6854')):
            donors = deepcopy(self.donors)
            donors[DONOR].update(change)
            with self.assertRaisesRegex(ValueError, 'late history'):
                merge(self.base, self.extra, self.proof, donors)

    def test_matching_profile_does_not_permit_mixing_builds(self):
        proof = self.proof['1118948']
        self.assertEqual(proof['serverBuild'], '6856')
        self.assertEqual(len(proof['historyIds']), 3)
        donors = deepcopy(self.donors)
        donors[proof['historyIds'][0]]['serverBuild'] = '6852'
        with self.assertRaisesRegex(ValueError, 'Wrong build'):
            merge(self.base, self.extra, self.proof, donors)
        self.assertEqual(self.result['otherChecks']['rejectedHistoryPlan']['delaySeconds'], 2106)
        self.assertEqual(set(self.result['otherChecks']['boundaryHeaders'].values()), {'6857'})

    def test_supplemental_pair_has_common_cutoff_and_anchored_sides(self):
        anchors = {71: '2', 75: '10'}
        self.assertEqual(anchored_side(anchors, 71, 75), 'radiant')
        self.assertEqual(anchored_side(anchors, 75, 71), 'dire')
        with self.assertRaises(ValueError):
            anchored_side(anchors, 72, 71)
        with self.assertRaises(ValueError):
            anchored_side({71: '2', 75: '2'}, 71, 75)
        pair = self.result['recoveredH2']
        self.assertEqual(set(pair['rows']), set(TARGETS['1118668']))
        for mid, row in pair['rows'].items():
            self.assertEqual(row['cutoffAtUs'], self.proof['1118668']['startUs'])
            self.assertEqual(row['minimumPlayerMaps'], 43)
            target, = [r for r in self.extra['rows'] if r['matchId'] == mid]
            self.assertEqual(target['inputs'][:2], [row['inputs'][k] for k in self.extra['orders']['H2']])

    def test_refuse_partial_duplicate_and_wrong_window(self):
        rows = self.extra['rows']
        for bad in (rows[:-1], [rows[1], *rows[1:]], [dict(rows[0], window='validation'), *rows[1:]],
                    [dict(rows[0], inputs=rows[0]['inputs'][:-1]), *rows[1:]]):
            with self.assertRaises(ValueError):
                merge(self.base, dict(self.extra, rows=bad), self.proof, self.donors)

    def test_guard_does_not_override_another_partition_or_missing_membership(self):
        group = dict(series='12', membership='complete_map_list', maps=['101', '102'])
        def status(eligible, others):
            return classify(group, eligible, {}, others, {}, {}, {}, {}, [])
        self.assertEqual(status(set(), (set(), set())), 'outside_exposure_guard')
        self.assertEqual(status({'12'}, ({'102'}, set())), 'other_partition')
        self.assertEqual(status({'12'}, (set(), {series_key('12')})), 'other_partition')
        self.assertEqual(status({'12'}, (set(), {'opendota:12'})), 'other_partition')
        self.assertEqual(status({'12'}, (set(), set())), 'missing_paired_h2')
        group['membership'] = 'ambiguous_or_missing_bracket_node'
        self.assertEqual(status({'12'}, (set(), set())), 'bracket_unverified')
